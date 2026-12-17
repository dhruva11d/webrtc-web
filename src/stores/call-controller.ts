import { createStore } from "zustand/vanilla";
import type { KeyManager } from "../lib/e2ee/key-manager";
import { errorCodeOf,EventError, NotOnlineError, SignedOutError } from "../lib/errors";
import { newRequestId, type EventsClient } from "../lib/events-client";
import type { Timers } from "../lib/timers";
import type { CallPhase, CallView, Connection, ServerMessage } from "../lib/types";
import type { MediaController } from "./media-controller";

export type CallData = {
  id: string;
  phase: CallPhase;
  incoming: boolean;
  peer: Connection;
  peerRinging?: boolean;
  peerMuted?: boolean;
  peerCameraOff?: boolean;
};

export type CallState =
  | { kind: "idle"; errorCode?: string }
  | { kind: "starting"; peer: Connection }
  | { kind: "ongoing"; call: CallData; errorCode?: string }
  | { kind: "over"; call: CallData; reason: string | null };

const ONLINE_WAIT = 10_000;

/**
 * Shows the call the server says exists. It has no timers for a call and decides nothing about one: a tap
 * sends a request, and what appears on screen is the answer.
 */
export class CallController {
  /** The call is going on as a group call: it must start as muted as this one was. */
  onUpgrade?: (muted: boolean, cameraOff: boolean) => void;
  readonly store = createStore<{ call: CallState }>(() => ({ call: { kind: "idle" } }));
  /** Bumped by a new call and by giving up, so a late answer to an abandoned request is cancelled. */
  private attempt = 0;
  private stop: () => void;
  /** A call that was already going on when this page connected. */
  private resumed: string | null = null;

  constructor(
    private events: EventsClient,
    private getCall: (callId: string) => Promise<CallView>,
    private media: MediaController,
    private timers: Timers,
    private keys?: KeyManager,
  ) {
    this.stop = events.onMessage((m) => this.onMessage(m));
    media.onNeedTicket = () => this.renewMedia();
  }

  dispose() {
    this.stop();
  }

  private get state(): CallState {
    return this.store.getState().call;
  }

  private set(call: CallState) {
    this.store.setState({ call });
  }

  async call(peer: Connection): Promise<void> {
    if (this.state.kind === "starting" || this.state.kind === "ongoing") return;
    const attempt = ++this.attempt;
    this.set({ kind: "starting", peer });
    // The same id on every try: if only the answer was lost, the server returns the call it already made.
    const id = newRequestId();
    for (let tries = 0; ; tries++) {
      try {
        const reply = await this.events.request("call.start", { to_user_id: peer.id }, id);
        this.started(attempt, peer, reply);
        return;
      } catch (error) {
        const retry = error instanceof NotOnlineError && tries === 0 && (await this.backOnline());
        if (retry && attempt === this.attempt) continue;
        if (attempt === this.attempt) this.set({ kind: "idle", errorCode: errorCodeOf(error) });
        return;
      }
    }
  }

  accept() {
    return this.ask("call.accept");
  }

  decline() {
    return this.ask("call.decline");
  }

  /** The one red button. Which request it sends depends on what the server last said. */
  async hangUp(): Promise<void> {
    const state = this.state;
    if (state.kind === "starting") {
      this.attempt++;
      this.set({ kind: "idle" });
      return;
    }
    if (state.kind !== "ongoing") return;
    if (state.call.phase !== "ringing") return this.ask("call.end");
    return this.ask(state.call.incoming ? "call.decline" : "call.cancel");
  }

  dismiss() {
    if (this.state.kind === "over" || this.state.kind === "idle") this.set({ kind: "idle" });
  }

  /** On sign-out nothing of the previous person's call may stay on screen. */
  reset() {
    this.attempt++;
    this.keys?.end();
    this.media.leave();
    this.set({ kind: "idle" });
  }

  toggleMute() {
    this.media.toggleMute();
    this.sendPeerState();
  }

  toggleCamera() {
    this.media.toggleCamera();
    this.sendPeerState();
  }

  sendPeerState() {
    const state = this.state;
    if (state.kind !== "ongoing") return;
    const { muted, cameraOff } = this.media.store.getState();
    this.events.send("peer.state", { call_id: state.call.id, muted, camera_off: cameraOff });
  }

  /** The media layer asks for this when it must join again, for example after a network change. */
  renewMedia() {
    const state = this.state;
    if (state.kind === "ongoing") this.events.send("call.media", { call_id: state.call.id, id: newRequestId() });
  }

  private started(attempt: number, peer: Connection, reply: ServerMessage) {
    const callId = reply.call_id!;
    if (attempt !== this.attempt) {
      // The person gave up before the server answered: cancel the call that now exists.
      this.events.send("call.cancel", { call_id: callId, id: newRequestId() });
      return;
    }
    const call: CallData = { id: callId, phase: reply.state!, incoming: false, peer };
    this.set(
      call.phase === "ended"
        ? { kind: "over", call, reason: reply.end_reason ?? null }
        : { kind: "ongoing", call },
    );
  }

  private backOnline(): Promise<boolean> {
    if (this.events.status === "online") return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = (online: boolean) => {
        stopTimer();
        stopListening();
        resolve(online);
      };
      const stopTimer = this.timers.after(ONLINE_WAIT, () => done(false));
      const stopListening = this.events.onStatus((status) => status === "online" && done(true));
    });
  }

  private async ask(type: string): Promise<void> {
    const state = this.state;
    if (state.kind !== "ongoing") return;
    try {
      // The answer also arrives on the message stream, which is where the screen is updated.
      await this.events.request(type, { call_id: state.call.id });
    } catch (error) {
      if (error instanceof EventError && error.code === "not_found") {
        this.over(state.call, null);
        return;
      }
      const now = this.state;
      if (now.kind === "ongoing" && now.call.id === state.call.id) {
        this.set({ ...now, errorCode: errorCodeOf(error) });
      }
    }
  }

  private onMessage(m: ServerMessage) {
    switch (m.type) {
      case "hello.ok": {
        const open = m.open_call ?? null;
        // A group call belongs to GroupController, also the one this 1:1 call has just become.
        if (open && "participants" in open) {
          this.release((open as unknown as { call_id: string }).call_id);
          void this.onSnapshot(null);
        } else void this.onSnapshot(open);
        break;
      }
      case "call.participants":
        this.release(m.call_id!);
        break;
      case "call.incoming":
        if (m.kind !== "group") this.onIncoming(m);
        break;
      case "call.state":
        // A group reply to call.invite can carry this call's id while it is still a 1:1 call.
        if (m.kind !== "group") this.onState(m);
        break;
      case "call.ringing":
        this.update(m, { peerRinging: true });
        break;
      case "peer.state":
        this.update(m, { peerMuted: m.muted, peerCameraOff: m.camera_off });
        break;
      case "call.accepted": {
        const state = this.state;
        if (m.kind !== "group" && state.kind === "ongoing" && state.call.id === m.call_id && m.media && "watch" in m.media) {
          if (m.e2ee && m.leader_id) {
            this.keys?.update({
              callId: m.call_id!,
              leaderId: m.leader_id,
              others: [{ userId: state.call.peer.id, deviceId: m.peer_device_id }],
              resumed: this.resumed === m.call_id,
            });
          }
          void this.media.join(m.media, m.e2ee || this.keys?.covers(m.call_id!)).then(() => this.sendPeerState());
        }
        break;
      }
    }
  }

  /** Somebody was added: the call goes on as a group call, so this screen lets go without ending it. */
  private release(callId: string) {
    const state = this.state;
    if (state.kind !== "ongoing" || state.call.id !== callId) return;
    const { muted, cameraOff } = this.media.store.getState();
    this.onUpgrade?.(muted, cameraOff);
    this.media.leave();
    this.set({ kind: "idle" });
  }

  private update(m: ServerMessage, change: Partial<CallData>) {
    const state = this.state;
    if (state.kind === "ongoing" && state.call.id === m.call_id) {
      this.set({ kind: "ongoing", call: { ...state.call, ...change } });
    }
  }

  /** Sent by the server on every connection: it replaces whatever the screen showed. */
  private async onSnapshot(open: CallView | null) {
    const state = this.state;
    if (state.kind === "starting") return; // the retry of call.start will answer
    if (!open) {
      if (state.kind === "ongoing") await this.endedWhileAway(state.call);
      return;
    }
    const same = state.kind === "ongoing" && state.call.id === open.id ? state.call : undefined;
    const call: CallData = {
      ...same,
      id: open.id,
      phase: open.state,
      incoming: open.role === "callee",
      peer: open.peer,
    };
    this.set({ kind: "ongoing", call });
    if (call.phase === "ringing") {
      if (call.incoming) this.confirmRinging(call.id);
    } else {
      if (!same) this.resumed = call.id;
      this.renewMedia(); // the page may have been reloaded and have no ticket any more
    }
  }

  private async endedWhileAway(call: CallData) {
    let reason: string | null = null;
    try {
      reason = (await this.getCall(call.id)).end_reason ?? null;
    } catch (error) {
      if (error instanceof SignedOutError) return;
      // The call is over either way: only the reason is unknown.
    }
    const now = this.state;
    if (now.kind === "ongoing" && now.call.id === call.id) this.over(call, reason);
  }

  private onIncoming(m: ServerMessage) {
    const callId = m.call_id!;
    const state = this.state;
    // The server allows one call per person, so anything else here is a repeat or arrived late.
    if (state.kind === "ongoing" || state.kind === "starting") return;
    if (state.kind === "over" && state.call.id === callId) return;
    this.set({ kind: "ongoing", call: { id: callId, phase: "ringing", incoming: true, peer: m.from! } });
    this.confirmRinging(callId);
  }

  private confirmRinging(callId: string) {
    this.events.send("call.received", { call_id: callId, id: newRequestId() });
  }

  private onState(m: ServerMessage) {
    const state = this.state;
    // Only the call on screen. Ended is final, so a late message cannot bring a finished call back.
    if (state.kind !== "ongoing" || state.call.id !== m.call_id) return;
    if (m.state === "ended") this.over(state.call, m.end_reason ?? null);
    else if (m.state && m.state !== state.call.phase) {
      this.set({ kind: "ongoing", call: { ...state.call, phase: m.state } });
    }
  }

  private over(call: CallData, reason: string | null) {
    this.set({ kind: "over", call: { ...call, phase: "ended" }, reason });
    this.keys?.end();
    this.media.leave();
  }
}
