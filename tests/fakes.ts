import { EventsClient, type EventSocket } from "../src/lib/events-client";
import type { MediaEngine } from "../src/lib/media-engine";
import type { Sfu } from "../src/lib/sfu-client";
import type { Timers } from "../src/lib/timers";
import type { MediaTicket } from "../src/lib/types";

/** Lets promises that are already resolved run on. */
export const settle = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve();
};

/** Time that moves only when a test says so. */
export class FakeTimers implements Timers {
  now = 1_000_000;
  private next = 0;
  private waiting = new Map<number, { at: number; every?: number; run: () => void }>();

  after(ms: number, run: () => void) {
    return this.add({ at: this.now + ms, run });
  }

  every(ms: number, run: () => void) {
    return this.add({ at: this.now + ms, every: ms, run });
  }

  async advance(ms: number) {
    const end = this.now + ms;
    for (;;) {
      await settle();
      const due = [...this.waiting].filter(([, t]) => t.at <= end).sort(([, a], [, b]) => a.at - b.at)[0];
      if (!due) break;
      const [id, timer] = due;
      this.now = timer.at;
      if (timer.every) timer.at += timer.every;
      else this.waiting.delete(id);
      timer.run();
    }
    this.now = end;
    await settle();
  }

  private add(timer: { at: number; every?: number; run: () => void }) {
    const id = ++this.next;
    this.waiting.set(id, timer);
    return () => void this.waiting.delete(id);
  }
}

export class FakeSocket implements EventSocket {
  onmessage: EventSocket["onmessage"] = null;
  onclose: EventSocket["onclose"] = null;
  onopen: EventSocket["onopen"] = null;
  sent: Record<string, unknown>[] = [];
  closed = false;

  send(data: string) {
    this.sent.push(JSON.parse(data));
  }

  close() {
    this.closed = true;
  }

  server(message: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify({ v: 1, ...message }) });
  }

  last(type: string) {
    return this.sent.filter((m) => m.type === type).at(-1);
  }
}

export function fakeEvents(timers = new FakeTimers()) {
  const sockets: FakeSocket[] = [];
  const events = new EventsClient({
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    accessToken: async () => "token",
    stillSignedIn: async () => true,
    timers,
    now: () => timers.now,
  });
  const socket = () => sockets.at(-1)!;
  const connect = async (openCall: unknown = null) => {
    events.start();
    await settle();
    socket().onopen?.();
    socket().server({ type: "hello.ok", open_call: openCall });
    await settle();
  };
  return { events, timers, sockets, socket, connect };
}

export const stream = (name: string) => ({ name }) as unknown as MediaStream;

export class FakeEngine implements MediaEngine {
  onFailed: MediaEngine["onFailed"] = null;
  onRemoteMedia: MediaEngine["onRemoteMedia"] = null;
  log: string[] = [];
  closed = false;

  constructor(private failOpen?: Error) {}

  async openLocalMedia(muted: boolean, cameraOff: boolean) {
    if (this.failOpen) throw this.failOpen;
    this.log.push(`open muted=${muted} cameraOff=${cameraOff}`);
    return { stream: stream("local"), hasCamera: true };
  }

  async createPublishOffer() {
    return "publish-offer";
  }

  async setPublishAnswer(sdp: string) {
    this.log.push(`publish ${sdp}`);
  }

  async createSubscribeOffer() {
    return "subscribe-offer";
  }

  async setSubscribeAnswer(sdp: string) {
    this.log.push(`subscribe ${sdp}`);
    this.onRemoteMedia?.(stream("remote"));
  }

  setMuted(muted: boolean) {
    this.log.push(`muted ${muted}`);
  }

  setCameraEnabled(enabled: boolean) {
    this.log.push(`camera ${enabled}`);
  }

  async switchCamera() {
    return null;
  }

  async stats() {
    return [];
  }

  close() {
    this.closed = true;
  }
}

export function fakeSfu(publishers: () => string[] = () => ["them"]) {
  const log: string[] = [];
  const sfu: Sfu = {
    publish: async (ticket) => (log.push(`publish ${ticket.room}`), "publish-answer"),
    publishers: async () => publishers(),
    subscribe: async (_ticket, from) => (log.push(`subscribe ${from}`), { id: "sub", answerSdp: "subscribe-answer" }),
    selectAutomatic: async (_ticket, id) => void log.push(`select ${id}`),
    openDownlink: async (ticket) => (log.push(`downlink ${ticket.room}`), { id: "down", answerSdp: "down-answer" }),
    want: async (_ticket, _id, want) => void log.push(`want ${want.map((w) => `${w.seat}:${w.tier}`).join(" ")}`),
  };
  return { sfu, log };
}

export const ticket = (room = "room1"): MediaTicket => ({
  sfu_url: "https://elsewhere.invalid",
  token: "secret",
  room,
  publish_as: "me",
  watch: ["them"],
});
