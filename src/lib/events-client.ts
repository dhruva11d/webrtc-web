import { ApiError, EventError, NetworkError, NotOnlineError, SignedOutError } from "./errors";
import type { LinkStatus, ServerMessage } from "./types";
import type { Timers } from "./timers";

export interface EventSocket {
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: ((event: { code: number }) => void) | null;
  onopen: (() => void) | null;
  send(data: string): void;
  close(): void;
}

export type EventsOptions = {
  connect: () => EventSocket;
  accessToken: () => Promise<string>;
  /** Asked when the server refuses the socket's login: false means sign out. */
  stillSignedIn: () => Promise<boolean>;
  /** What this app adds to `hello`: its capabilities and its encryption device. */
  hello?: () => Promise<Record<string, unknown>>;
  timers: Timers;
  now?: () => number;
};

const BACKOFF = [500, 1000, 2000, 4000, 8000];
const PING_EVERY = 15_000;
const SILENCE_LIMIT = 35_000;
const REPLY_TIMEOUT = 10_000;

export const newRequestId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, "0")).join("");

/**
 * Keeps one signed-in socket to /v1/events and reconnects when it drops. It stores no call state: every
 * connection starts with the server's snapshot (`hello.ok`), which is the truth.
 */
export class EventsClient {
  status: LinkStatus = "offline";
  private socket: EventSocket | null = null;
  private running = false;
  private attempt = 0;
  private generation = 0;
  private lastHeard = 0;
  private stopPing: (() => void) | null = null;
  private stopRetry: (() => void) | null = null;
  private waiting = new Map<string, { resolve: (m: ServerMessage) => void; reject: (e: Error) => void }>();
  private messageListeners = new Set<(message: ServerMessage) => void>();
  private statusListeners = new Set<(status: LinkStatus) => void>();
  private now: () => number;

  constructor(private options: EventsOptions) {
    this.now = options.now ?? Date.now;
  }

  onMessage(listener: (message: ServerMessage) => void) {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onStatus(listener: (status: LinkStatus) => void) {
    this.statusListeners.add(listener);
    return () => this.statusListeners.delete(listener);
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.attempt = 0;
    void this.open();
  }

  stop() {
    this.running = false;
    this.drop();
    this.setStatus("offline");
  }

  /** Resolves with the server's answer, which is the call as it really is. */
  request(type: string, fields: Record<string, unknown>, id = newRequestId()): Promise<ServerMessage> {
    if (this.status !== "online") return Promise.reject(new NotOnlineError());
    return new Promise((resolve, reject) => {
      const stop = this.options.timers.after(REPLY_TIMEOUT, () => {
        this.waiting.delete(id);
        reject(new NotOnlineError());
      });
      this.waiting.set(id, {
        resolve: (m) => (stop(), resolve(m)),
        reject: (e) => (stop(), reject(e)),
      });
      this.send(type, { ...fields, id });
    });
  }

  /** For messages with no direct answer. Dropped when there is no socket. */
  send(type: string, fields: Record<string, unknown> = {}) {
    if (this.status !== "online") return;
    this.socket?.send(JSON.stringify({ v: 1, type, ...fields }));
  }

  private async open() {
    if (!this.running) return;
    const generation = ++this.generation;
    this.setStatus("connecting");
    let token: string;
    try {
      token = await this.options.accessToken();
    } catch (error) {
      if (generation !== this.generation) return;
      if (error instanceof SignedOutError) {
        this.running = false;
        this.setStatus("signedOut");
      } else if (error instanceof NetworkError || error instanceof ApiError) {
        this.retryLater();
      } else {
        throw error;
      }
      return;
    }
    if (generation !== this.generation) return;
    let extra: Record<string, unknown> = {};
    if (this.options.hello) {
      // Without it the call features still work, only unencrypted.
      extra = await this.options.hello().catch(() => ({}));
      if (generation !== this.generation) return;
    }
    const socket = (this.socket = this.options.connect());
    this.lastHeard = this.now();
    socket.onopen = () => socket.send(JSON.stringify({ v: 1, type: "hello", access_token: token, caps: ["group"], ...extra }));
    socket.onmessage = (event) => this.receive(generation, event.data);
    socket.onclose = (event) => void this.closed(generation, event.code);
    this.stopPing = this.options.timers.every(PING_EVERY, () => this.pingTime(generation));
  }

  private receive(generation: number, data: unknown) {
    if (generation !== this.generation || typeof data !== "string") return;
    this.lastHeard = this.now();
    let message: ServerMessage;
    try {
      message = JSON.parse(data) as ServerMessage;
    } catch {
      return;
    }
    if (!message || typeof message !== "object" || message.type === "pong") return;
    if (message.type === "hello.ok") {
      this.attempt = 0;
      this.setStatus("online");
    }
    if (message.reply_to) {
      const waiting = this.waiting.get(message.reply_to);
      this.waiting.delete(message.reply_to);
      if (message.type === "error") waiting?.reject(new EventError(message.code ?? "unknown"));
      else waiting?.resolve(message);
    }
    this.messageListeners.forEach((listener) => listener(message));
  }

  private pingTime(generation: number) {
    if (generation !== this.generation) return;
    // A socket can be dead without saying so, for example after a change of network.
    if (this.now() - this.lastHeard > SILENCE_LIMIT) {
      this.drop();
      this.retryLater();
      return;
    }
    this.send("ping");
  }

  private async closed(generation: number, code: number) {
    if (generation !== this.generation) return;
    this.drop();
    if (!this.running) return;
    const afterDrop = this.generation;
    if (code === 4001) {
      this.running = false;
      this.setStatus("replaced");
      return;
    }
    if (code === 4401) {
      let alive = true;
      try {
        alive = await this.options.stillSignedIn();
      } catch (error) {
        alive = !(error instanceof SignedOutError);
      }
      if (afterDrop !== this.generation) return;
      if (!alive) {
        this.running = false;
        this.setStatus("signedOut");
        return;
      }
    }
    this.retryLater();
  }

  private drop() {
    this.generation++;
    this.stopPing?.();
    this.stopRetry?.();
    const socket = this.socket;
    this.socket = null;
    // Before the waiting requests fail: whoever retries must not find the status still saying online.
    if (this.status === "online") this.setStatus("offline");
    const waiting = [...this.waiting.values()];
    this.waiting.clear();
    waiting.forEach((w) => w.reject(new NotOnlineError()));
    socket?.close();
  }

  private retryLater() {
    if (!this.running) return;
    this.setStatus("offline");
    const wait = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
    this.attempt++;
    this.stopRetry?.();
    this.stopRetry = this.options.timers.after(wait, () => void this.open());
  }

  private setStatus(status: LinkStatus) {
    if (status === this.status) return;
    this.status = status;
    this.statusListeners.forEach((listener) => listener(status));
  }
}
