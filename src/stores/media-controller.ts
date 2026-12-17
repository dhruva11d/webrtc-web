import { createStore } from "zustand/vanilla";
import { MediaPermissionError, type MediaEngine } from "../lib/media-engine";
import type { Sfu } from "../lib/sfu-client";
import type { Timers } from "../lib/timers";
import type { MediaTicket } from "../lib/types";

export type MediaState = {
  /** `joined`: sending, and waiting for the other person or receiving them. */
  status: "off" | "joining" | "joined" | "retrying" | "denied";
  muted: boolean;
  cameraOff: boolean;
  hasCamera: boolean;
  local: MediaStream | null;
  remote: MediaStream | null;
};

const OFF: MediaState = {
  status: "off",
  muted: false,
  cameraOff: false,
  hasCamera: true,
  local: null,
  remote: null,
};

const PEER_POLL = 500;
const PEER_WAIT = 20_000;
const RETRY_AFTER = 2_000;

export class MediaController {
  readonly store = createStore<MediaState>(() => OFF);
  /** Asks the server for a new ticket: the old one may have expired. */
  onNeedTicket: (() => void) | null = null;
  private engine: MediaEngine | null = null;
  private room: string | null = null;
  private stopRetry: (() => void) | null = null;
  /** Bumped by every join and leave, so that work for an abandoned join stops after its next await. */
  private generation = 0;

  constructor(
    private sfu: Sfu,
    private createEngine: (encrypted: boolean) => MediaEngine,
    private timers: Timers,
    private now: () => number = Date.now,
  ) {}

  async join(ticket: MediaTicket, encrypted = false): Promise<void> {
    const { status } = this.store.getState();
    if (this.room === ticket.room && (status === "joining" || status === "joined")) return;
    const generation = ++this.generation;
    const stale = () => generation !== this.generation;
    this.stopRetry?.();
    this.closeEngine();
    this.room = ticket.room;
    const engine = (this.engine = this.createEngine(encrypted));
    engine.onFailed = () => this.failed(generation);
    engine.onRemoteMedia = (remote) => {
      if (!stale()) this.store.setState({ remote });
    };
    this.store.setState({ status: "joining", local: null, remote: null });
    try {
      const { muted, cameraOff } = this.store.getState();
      const { stream, hasCamera } = await engine.openLocalMedia(muted, cameraOff);
      if (stale()) return;
      this.store.setState({ local: stream, hasCamera });

      const publishOffer = await engine.createPublishOffer();
      if (stale()) return;
      const publishAnswer = await this.sfu.publish(ticket, publishOffer);
      if (stale()) return;
      await engine.setPublishAnswer(publishAnswer);
      if (stale()) return;
      this.store.setState({ status: "joined" });

      // Subscribing before the other person sends would fix the wrong video codec for this connection.
      const peer = ticket.watch[0];
      await this.waitFor(ticket, peer, generation);
      if (stale()) return;
      const subscribeOffer = await engine.createSubscribeOffer();
      if (stale()) return;
      const subscription = await this.sfu.subscribe(ticket, peer, subscribeOffer);
      if (stale()) return;
      await engine.setSubscribeAnswer(subscription.answerSdp);
      if (stale()) return;
      await this.sfu.selectAutomatic(ticket, subscription.id);
    } catch (error) {
      if (stale()) return;
      if (error instanceof MediaPermissionError) {
        this.closeEngine();
        this.store.setState({ status: "denied", local: null });
      } else {
        console.warn("join failed:", error instanceof Error ? error.message : "unknown error");
        this.failed(generation);
      }
    }
  }

  toggleMute() {
    const muted = !this.store.getState().muted;
    this.engine?.setMuted(muted);
    this.store.setState({ muted });
  }

  toggleCamera() {
    const cameraOff = !this.store.getState().cameraOff;
    this.engine?.setCameraEnabled(!cameraOff);
    this.store.setState({ cameraOff });
  }

  async switchCamera() {
    const generation = this.generation;
    try {
      const stream = await this.engine?.switchCamera();
      if (stream && generation === this.generation) this.store.setState({ local: stream });
    } catch {
      // The other camera would not open: join again, which opens the default one.
      this.failed(generation);
    }
  }

  async stats(): Promise<string[]> {
    try {
      return (await this.engine?.stats()) ?? [];
    } catch {
      // The connection can close between asking and answering.
      return [];
    }
  }

  leave() {
    this.generation++;
    this.stopRetry?.();
    this.room = null;
    this.closeEngine();
    this.store.setState(OFF);
  }

  private async waitFor(ticket: MediaTicket, peer: string, generation: number) {
    const deadline = this.now() + PEER_WAIT;
    while (generation === this.generation) {
      if ((await this.sfu.publishers(ticket)).includes(peer)) return;
      if (this.now() > deadline) throw new Error("the other side sent no video");
      await new Promise<void>((resolve) => this.timers.after(PEER_POLL, resolve));
    }
  }

  private failed(generation: number) {
    if (generation !== this.generation) return;
    this.generation++; // the rest of the failed join must not carry on and report success
    this.store.setState({ status: "retrying" });
    this.stopRetry?.();
    this.stopRetry = this.timers.after(RETRY_AFTER, () => this.onNeedTicket?.());
  }

  private closeEngine() {
    this.engine?.close();
    this.engine = null;
  }
}
