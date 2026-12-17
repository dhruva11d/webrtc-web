import { createStore } from "zustand/vanilla";
import type { KeyManager } from "../lib/e2ee/key-manager";
import { errorCodeOf } from "../lib/errors";
import { newRequestId, type EventsClient } from "../lib/events-client";
import { SLOTS, type GroupEngine } from "../lib/group-engine";
import { parseLink } from "../lib/join";
import { layout, NO_LAYOUT, type Layout, type LayoutState } from "../lib/group-layout";
import { MediaPermissionError } from "../lib/media-engine";
import type { Sfu, Want } from "../lib/sfu-client";
import type { Timers } from "../lib/timers";
import type { Connection, GroupSnapshot, GroupTicket, Participant, ServerMessage } from "../lib/types";

export type GroupCall =
  | { kind: "idle"; errorCode?: string }
  | { kind: "incoming"; callId: string; from: Connection; others: number }
  | { kind: "in"; callId: string; snapshot: GroupSnapshot | null; errorCode?: string; notice?: string }
  | { kind: "over"; reason: string | null };

export type GroupState = {
  /** The server offers group calls. */
  enabled: boolean;
  call: GroupCall;
  status: "off" | "joining" | "joined" | "retrying" | "denied";
  muted: boolean;
  cameraOff: boolean;
  hasCamera: boolean;
  local: MediaStream | null;
  /** By seat. */
  video: (MediaStreamTrack | null)[];
  audio: (MediaStreamTrack | null)[];
  dominant: string | null;
  active: string[];
  pinned: string | null;
  showAll: boolean;
  view: Layout | null;
  /** The join link, while the host is looking at it. */
  invite: { link: string; url?: string } | null;
  /** This network blocks UDP, so the server sends small pictures over TCP. */
  limited: boolean;
};

const noTracks = () => Array<MediaStreamTrack | null>(SLOTS).fill(null);

const MEDIA_OFF = {
  status: "off" as const,
  muted: false,
  cameraOff: false,
  hasCamera: true,
  local: null,
  video: noTracks(),
  audio: noTracks(),
  dominant: null,
  active: [] as string[],
  pinned: null,
  showAll: false,
  view: null,
  invite: null,
  limited: false,
};

const RETRY_AFTER = 2_000;
const WANT_GAP = 250;

/**
 * Shows the group call the server says this person is in, and keeps its media. Like CallController it decides nothing
 * about the call: a tap sends a request and the screen shows the answer.
 */
export class GroupController {
  readonly store = createStore<GroupState>(() => ({ enabled: false, call: { kind: "idle" }, ...MEDIA_OFF }));
  private engine: GroupEngine | null = null;
  private ticket: GroupTicket | null = null;
  private downlinkId = "";
  private generation = 0;
  private need: string[] | null = null;
  private lastSeq = 0;
  private spoke = new Map<string, number>();
  private layoutState: LayoutState = NO_LAYOUT;
  private lastWant = "";
  private wantQueued = false;
  private startId = "";
  /** A call this page took over while it was going on. */
  private resumed = "";
  /** Calls this page has left. A snapshot sent before the server heard of it must not bring one back. */
  private gone = new Set<string>();
  private stopRetry: (() => void) | null = null;
  private stopTick: (() => void) | null = null;
  private stopListening: () => void;

  constructor(
    private events: EventsClient,
    private sfu: Sfu,
    private createEngine: (encrypted: boolean) => GroupEngine,
    private timers: Timers,
    private me: () => string | null,
    private now: () => number = Date.now,
    private keys?: KeyManager,
  ) {
    this.stopListening = events.onMessage((m) => this.onMessage(m));
  }

  dispose() {
    this.reset();
    this.stopListening();
  }

  private get state() {
    return this.store.getState();
  }

  private callId() {
    const call = this.state.call;
    return call.kind === "in" || call.kind === "incoming" ? call.callId : null;
  }

  // ---- what the person does ----

  async start(userIds: string[]) {
    if (this.state.call.kind === "in" || this.state.call.kind === "incoming") return;
    this.startId = newRequestId();
    try {
      await this.events.request("call.start", { to_user_ids: userIds }, this.startId);
    } catch (error) {
      this.startId = "";
      this.store.setState({ call: { kind: "idle", errorCode: errorCodeOf(error) } });
    }
  }

  async invite(callId: string, userIds: string[]) {
    for (const userId of userIds) {
      try {
        const reply = await this.events.request("call.invite", { call_id: callId, user_id: userId });
        if (reply.busy?.length) this.note("Someone you added is in another call.");
      } catch (error) {
        const call = this.state.call;
        if (call.kind === "in") this.store.setState({ call: { ...call, errorCode: errorCodeOf(error) } });
        else this.store.setState({ call: { kind: "idle", errorCode: errorCodeOf(error) } });
        return;
      }
    }
  }

  async accept() {
    const call = this.state.call;
    if (call.kind !== "incoming") return;
    this.store.setState({ call: { kind: "in", callId: call.callId, snapshot: null } });
    this.tick();
    try {
      await this.events.request("call.accept", { call_id: call.callId });
    } catch (error) {
      this.over(null);
      this.store.setState({ call: { kind: "idle", errorCode: errorCodeOf(error) } });
    }
  }

  decline() {
    const call = this.state.call;
    if (call.kind !== "incoming") return;
    this.gone.add(call.callId);
    this.events.send("call.decline", { call_id: call.callId, id: newRequestId() });
    this.store.setState({ call: { kind: "idle" } });
  }

  async joinLink(text: string) {
    if (this.state.call.kind === "in" || this.state.call.kind === "incoming") return;
    const link = parseLink(text);
    if (!link) {
      this.store.setState({ call: { kind: "idle", errorCode: "link_invalid" } });
      return;
    }
    try {
      await this.events.request("call.join", { call_id: link.callId, link_token: link.token });
    } catch (error) {
      this.store.setState({ call: { kind: "idle", errorCode: errorCodeOf(error) } });
      return;
    }
    if (this.callId() !== link.callId.toLowerCase()) {
      this.gone.delete(link.callId.toLowerCase());
      this.store.setState({ call: { kind: "in", callId: link.callId.toLowerCase(), snapshot: null } });
      this.tick();
    }
  }

  // ---- what only the host can do; the server checks it ----

  remove(userId: string) {
    return this.ask("call.remove", { user_id: userId });
  }

  endForAll() {
    return this.ask("call.end_all", {});
  }

  async setLink(action: "on" | "reset" | "off") {
    const reply = await this.ask("call.link", { action });
    if (!reply) return;
    this.store.setState({ invite: reply.enabled && reply.link ? { link: reply.link, url: reply.url } : null });
  }

  closeInvite() {
    this.store.setState({ invite: null });
  }

  private async ask(type: string, fields: Record<string, string>): Promise<ServerMessage | null> {
    const callId = this.callId();
    if (!callId) return null;
    try {
      return await this.events.request(type, { call_id: callId, ...fields });
    } catch (error) {
      const call = this.state.call;
      if (call.kind === "in") this.store.setState({ call: { ...call, errorCode: errorCodeOf(error) } });
      return null;
    }
  }

  /** Also works with no line: the server drops whoever stops sending. */
  leave() {
    const callId = this.callId();
    if (callId) {
      this.gone.add(callId);
      this.events.send("call.leave", { call_id: callId, id: newRequestId() });
    }
    this.stopMedia();
    this.store.setState({ call: { kind: "idle" } });
  }

  dismiss() {
    const call = this.state.call;
    if (call.kind === "over" || call.kind === "idle") this.store.setState({ call: { kind: "idle" } });
  }

  reset() {
    this.stopMedia();
    this.store.setState({ call: { kind: "idle" } });
  }

  /** Keeps the choices of the 1:1 call that has become this one. */
  carryOver(muted: boolean, cameraOff: boolean) {
    this.engine?.setMuted(muted);
    this.engine?.setCameraEnabled(!cameraOff);
    this.store.setState({ muted, cameraOff });
  }

  toggleMute() {
    const muted = !this.state.muted;
    this.engine?.setMuted(muted);
    this.store.setState({ muted });
    this.sendPeerState();
  }

  toggleCamera() {
    const cameraOff = !this.state.cameraOff;
    this.engine?.setCameraEnabled(!cameraOff);
    this.store.setState({ cameraOff });
    this.sendPeerState();
  }

  async switchCamera() {
    const generation = this.generation;
    try {
      const stream = await this.engine?.switchCamera();
      if (stream && generation === this.generation) this.store.setState({ local: stream });
    } catch {
      this.failed(generation);
    }
  }

  togglePin(userId: string) {
    this.store.setState({ pinned: this.state.pinned === userId ? null : userId, showAll: false });
    this.relayout();
  }

  setShowAll(showAll: boolean) {
    this.store.setState({ showAll });
    this.relayout();
  }

  retryMedia() {
    const callId = this.callId();
    if (callId) this.events.send("call.media", { call_id: callId, id: newRequestId() });
  }

  async stats(): Promise<string[]> {
    try {
      return (await this.engine?.stats()) ?? [];
    } catch {
      return [];
    }
  }

  // ---- what the server says ----

  private onMessage(m: ServerMessage) {
    const mine = (p?: Participant[]) => p?.find((x) => x.user_id === this.me());
    switch (m.type) {
      case "hello.ok": {
        this.store.setState({ enabled: m.server_caps?.includes("group") ?? false });
        const open = m.open_call as unknown as GroupSnapshot | null | undefined;
        this.gone.clear(); // the server's word on reconnecting is newer than anything remembered
        if (open && "participants" in open) this.adopt(open);
        else if (this.callId()) this.over(null);
        break;
      }
      case "call.incoming":
        if (m.kind !== "group") return;
        if (this.state.call.kind === "in" || this.state.call.kind === "incoming") return;
        this.gone.delete(m.call_id!);
        this.store.setState({ call: { kind: "incoming", callId: m.call_id!, from: m.from!, others: m.others_count ?? 0 } });
        this.events.send("call.received", { call_id: m.call_id!, id: newRequestId() });
        break;
      case "call.participants": {
        const snapshot = m as unknown as GroupSnapshot;
        if (this.gone.has(snapshot.call_id) || mine(snapshot.participants)?.status !== "joined") return;
        const call = this.state.call;
        if (call.kind === "in" && call.callId === snapshot.call_id) {
          if (!call.snapshot || snapshot.version > call.snapshot.version) this.apply(snapshot);
        } else if (call.kind !== "in") {
          // A 1:1 call that somebody was added to, or a call accepted on the way here.
          this.store.setState({ call: { kind: "in", callId: snapshot.call_id, snapshot: null } });
          this.tick();
          this.apply(snapshot);
        }
        break;
      }
      case "call.accepted":
        if (m.kind === "group" && m.media && m.call_id === this.callId()) void this.join(m.media as GroupTicket, m.e2ee || this.keys?.covers(m.call_id!));
        break;
      case "call.state": {
        if (m.kind !== "group") return;
        if (this.startId && m.reply_to === this.startId) {
          this.startId = "";
          if (m.state === "ended") this.store.setState({ call: { kind: "over", reason: m.end_reason ?? null } });
          else {
            this.store.setState({ call: { kind: "in", callId: m.call_id!, snapshot: null } });
            this.tick();
            if (m.busy?.length) this.note("Some people are in another call and were not rung.");
          }
          return;
        }
        if (m.state === "ended" && m.call_id === this.callId()) this.over(m.end_reason ?? null);
        break;
      }
      case "call.removed":
        if (m.call_id === this.callId()) this.over("removed");
        break;
      case "call.speaking":
        if (m.call_id !== this.callId() || (m.seq ?? 0) <= this.lastSeq) return;
        this.lastSeq = m.seq!;
        this.store.setState({ dominant: m.dominant ?? null, active: m.active ?? [] });
        this.relayout();
        break;
      case "media.layers":
        if (m.call_id !== this.callId()) return;
        this.need = m.need ?? [];
        void this.engine?.setLayers(this.need).catch(() => {});
        break;
    }
  }

  /** The call as the server has it when this page connects: it replaces whatever was on screen. */
  private adopt(open: GroupSnapshot) {
    const me = open.participants.find((p) => p.user_id === this.me());
    if (me?.status === "joined") {
      const call = this.state.call;
      if (call.kind !== "in" || call.callId !== open.call_id) {
        const { muted, cameraOff } = this.state;
        this.stopMedia();
        this.resumed = open.call_id;
        this.store.setState({ muted, cameraOff, call: { kind: "in", callId: open.call_id, snapshot: null } });
        this.tick();
      }
      this.apply(open);
      this.retryMedia(); // the page may have been reloaded and have no ticket any more
    } else if (me) {
      const host = open.participants.find((p) => p.user_id === open.host_id);
      this.store.setState({
        call: {
          kind: "incoming",
          callId: open.call_id,
          from: { id: open.host_id, display_name: host?.name ?? "Someone" },
          others: open.participants.length - 1,
        },
      });
      this.events.send("call.received", { call_id: open.call_id, id: newRequestId() });
    }
  }

  private apply(snapshot: GroupSnapshot) {
    const call = this.state.call;
    if (call.kind !== "in") return;
    this.store.setState({ call: { ...call, snapshot } });
    this.shareKeys(snapshot);
    this.relayout();
  }

  private shareKeys(snapshot: GroupSnapshot) {
    if (!snapshot.e2ee) return;
    this.keys?.update({
      callId: snapshot.call_id,
      leaderId: snapshot.host_id,
      others: snapshot.participants
        .filter((p) => p.status === "joined" && p.user_id !== this.me())
        .map((p) => ({ userId: p.user_id, deviceId: p.device_id, seat: p.seat })),
      resumed: this.resumed === snapshot.call_id,
    });
  }

  private note(notice: string) {
    const call = this.state.call;
    if (call.kind === "in") this.store.setState({ call: { ...call, notice } });
  }

  private over(reason: string | null) {
    const callId = this.callId();
    if (callId) this.gone.add(callId);
    this.stopMedia();
    this.store.setState({ call: { kind: "over", reason } });
  }

  // ---- layout and what to ask for ----

  private tick() {
    this.stopTick?.();
    this.stopTick = this.timers.every(1000, () => this.relayout());
  }

  private relayout() {
    const { call, dominant, active, pinned } = this.state;
    if (call.kind !== "in" || !call.snapshot) return;
    const now = this.now();
    for (const id of active) this.spoke.set(id, now);
    const others = call.snapshot.participants.filter((p) => p.status === "joined" && p.user_id !== this.me() && p.seat !== null);
    const view = layout(
      others.map((p) => ({ id: p.user_id, joinedAt: Date.parse(p.joined_at ?? "") || 0, seat: p.seat!, lastSpokeAt: this.spoke.get(p.user_id) ?? 0 })),
      pinned,
      dominant,
      active,
      this.layoutState,
      now,
    );
    this.layoutState = view.state;
    this.store.setState({ view });
    this.sendWant();
    void this.readPath();
  }

  private async readPath() {
    const engine = this.engine;
    const limited = await engine?.usesTcp().catch(() => false);
    if (engine === this.engine && limited !== undefined && limited !== this.state.limited) this.store.setState({ limited });
  }

  private wanted(): Want[] {
    const { call, view, showAll, pinned } = this.state;
    if (call.kind !== "in" || !call.snapshot || !view) return [];
    const others = call.snapshot.participants.filter((p) => p.status === "joined" && p.user_id !== this.me() && p.seat !== null);
    return others.map((p) => ({
      seat: p.seat!,
      tier: showAll ? "grid" : !view.visible.includes(p.user_id) ? "hidden" : others.length === 1 ? "full" : "main",
      pinned: p.user_id === pinned,
    }));
  }

  /** At most one list per WANT_GAP: the server takes five a second. */
  private sendWant() {
    if (!this.downlinkId || !this.ticket || this.wantQueued) return;
    const want = this.wanted();
    const key = JSON.stringify(want);
    if (key === this.lastWant) return;
    this.wantQueued = true;
    this.lastWant = key;
    const [ticket, id] = [this.ticket, this.downlinkId];
    void this.sfu.want(ticket, id, want).catch(() => {
      this.lastWant = ""; // asked again at the next tick
    });
    this.timers.after(WANT_GAP, () => {
      this.wantQueued = false;
      this.sendWant();
    });
  }

  // ---- media ----

  private async join(ticket: GroupTicket, encrypted = false) {
    const { status } = this.state;
    if (this.ticket?.room === ticket.room && (status === "joining" || status === "joined")) return;
    const generation = ++this.generation;
    const stale = () => generation !== this.generation;
    this.stopRetry?.();
    this.closeEngine();
    this.ticket = ticket;
    const engine = (this.engine = this.createEngine(encrypted));
    engine.onFailed = () => this.failed(generation);
    engine.onTrack = (seat, track) => {
      if (stale()) return;
      const key = track.kind === "audio" ? "audio" : "video";
      const tracks = [...this.state[key]];
      tracks[seat] = track;
      this.store.setState({ [key]: tracks });
    };
    this.store.setState({ status: "joining", local: null, video: noTracks(), audio: noTracks() });
    try {
      const { stream, hasCamera } = await engine.openLocalMedia(this.state.muted, this.state.cameraOff);
      if (stale()) return;
      this.store.setState({ local: stream, hasCamera });

      const publishOffer = await engine.createPublishOffer();
      if (stale()) return;
      const publishAnswer = await this.sfu.publish(ticket, publishOffer);
      if (stale()) return;
      await engine.setPublishAnswer(publishAnswer);
      if (stale()) return;
      if (this.need) await engine.setLayers(this.need).catch(() => {});

      const downOffer = await engine.createDownlinkOffer();
      if (stale()) return;
      const down = await this.sfu.openDownlink(ticket, downOffer);
      if (stale()) return;
      await engine.setDownlinkAnswer(down.answerSdp);
      if (stale()) return;
      this.downlinkId = down.id;
      this.lastWant = "";
      this.store.setState({ status: "joined" });
      this.relayout();
      this.sendPeerState();
    } catch (error) {
      if (stale()) return;
      if (error instanceof MediaPermissionError) {
        this.closeEngine();
        this.store.setState({ status: "denied", local: null });
      } else {
        console.warn("group join failed:", error instanceof Error ? error.message : "unknown error");
        this.failed(generation);
      }
    }
  }

  private sendPeerState() {
    const callId = this.callId();
    const { muted, cameraOff, status } = this.state;
    if (callId && status === "joined") this.events.send("peer.state", { call_id: callId, muted, camera_off: cameraOff });
  }

  private failed(generation: number) {
    if (generation !== this.generation) return;
    this.generation++;
    this.store.setState({ status: "retrying" });
    this.stopRetry?.();
    this.stopRetry = this.timers.after(RETRY_AFTER, () => this.retryMedia());
  }

  private closeEngine() {
    this.engine?.close();
    this.engine = null;
    this.downlinkId = "";
  }

  private stopMedia() {
    this.generation++;
    this.stopRetry?.();
    this.stopTick?.();
    // Not while nothing was going on: a 1:1 call that is becoming this one has the keys.
    if (this.ticket || this.state.call.kind === "in") this.keys?.end();
    this.resumed = "";
    this.closeEngine();
    this.ticket = null;
    this.need = null;
    this.lastSeq = 0;
    this.spoke.clear();
    this.layoutState = NO_LAYOUT;
    this.startId = "";
    this.store.setState({ ...MEDIA_OFF, video: noTracks(), audio: noTracks() });
  }
}
