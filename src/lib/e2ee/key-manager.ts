import { createStore } from "zustand/vanilla";
import type { EventsClient } from "../events-client";
import { newRequestId } from "../events-client";
import type { Timers } from "../timers";
import type { ServerMessage } from "../types";
import { fingerprint, fromBase64, open, seal, securityCode, type Envelope, type Identity } from "./envelope";
import type { FrameKeys, FrameReport } from "./frames";
import type { CallMemory, DeviceKey, Pins } from "./store";

/** `none`: not an encrypted call. `encrypted` is shown only for what this app itself has seen (16 section 4.4). */
export type LockState = "none" | "securing" | "encrypted" | "unverified" | "cannot_decrypt";

export type Lock = {
  state: LockState;
  /** People whose frames cannot be opened. */
  cannot: string[];
  /** People whose security key is not the one seen before. */
  changed: string[];
  code: string | null;
};

export type Member = { userId: string; deviceId?: string; seat?: number | null };

export type KeyCallInfo = {
  callId: string;
  /** Who makes the keys: the host, or the caller of a 1:1 call. */
  leaderId: string;
  /** Everybody else who is in. */
  others: Member[];
  /** This page took over a call that was already going on, so others may hold a key. */
  resumed?: boolean;
};

export type KeyDeps = {
  events: Pick<EventsClient, "send" | "onMessage">;
  identity: () => Promise<Identity | null>;
  keysOf: (userId: string) => Promise<DeviceKey[]>;
  pins: Pins;
  memory: CallMemory;
  frames: FrameKeys;
  timers: Timers;
  me: () => string | null;
  now?: () => number;
};

/** A new key is installed at once and used this much later, so every receiver has it first (decision E-6). */
export const SWITCH_DELAY = 1000;
const KEEP_OLD = 10_000;
const ANSWER_WAIT = 2000;
const FAIL_AFTER = 2000;
const FORGET_FAILURE = 5000;
const ASK_AGAIN = [2000, 4000, 8000, 12_000];

const NONE: Lock = { state: "none", cannot: [], changed: [], code: null };

/** Keeps the key of the encrypted call this page is in. The key lives only in memory and is never logged. */
export class KeyManager {
  readonly store = createStore<Lock>(() => NONE);
  private call: KeyCallInfo | null = null;
  private covered: string | null = null;
  private key: { epoch: number; material: Uint8Array } | null = null;
  private sent = false;
  private opened = new Set<string>();
  /** Lines that cannot be opened at the moment, keyed "userId|kind". */
  private bad = new Map<string, { since: number; last: number }>();
  private reasked = new Set<string>();
  private changed = new Map<string, string>();
  private code: string | null = null;
  private deviceKeys = new Map<string, DeviceKey>();
  /** A key message that came before this page knew the call or its new leader. */
  private held: ServerMessage | null = null;
  private asked = 0;
  /** This page makes the keys now, but first asks whether somebody holds the one in use. */
  private waiting = false;
  private stops: (() => void)[] = [];
  private stopAsk: (() => void) | null = null;
  private stopSwitch: (() => void) | null = null;
  private generation = 0;
  private queue: Promise<void> = Promise.resolve();
  private now: () => number;

  constructor(private deps: KeyDeps) {
    this.now = deps.now ?? Date.now;
    deps.events.onMessage((m) => {
      if (m.type === "call.key") this.run(() => this.receive(m));
      else if (m.type === "call.key.needed") this.run(() => this.answer(m));
    });
    deps.frames.onReport((report) => this.report(report));
  }

  /** Called with every snapshot or ticket of an encrypted call. */
  update(info: KeyCallInfo) {
    if (this.call && this.call.callId !== info.callId) this.end();
    this.covered = info.callId;
    if (this.deps.memory.epoch(info.callId) === undefined) this.deps.memory.note(info.callId, -1);
    this.run(() => this.apply(info));
  }

  /** True for a call that was ever known here to be encrypted, also before a reload, whatever a later message says. */
  covers(callId: string) {
    return this.covered === callId || this.deps.memory.epoch(callId) !== undefined;
  }

  /** The call is over or left: the key is forgotten. */
  end() {
    this.generation++;
    this.stops.forEach((stop) => stop());
    this.stops = [];
    this.stopAsk?.();
    this.stopSwitch?.();
    if (this.call) this.deps.frames.reset();
    this.call = null;
    this.covered = null;
    this.key = null;
    this.sent = false;
    this.asked = 0;
    this.waiting = false;
    this.code = null;
    this.held = null;
    this.opened.clear();
    this.bad.clear();
    this.reasked.clear();
    this.changed.clear();
    this.deviceKeys.clear();
    this.store.setState(NONE, true);
  }

  /** The person has seen that a security key changed and goes on. */
  accept() {
    this.changed.forEach((print, userId) => this.deps.pins.add(userId, print));
    this.changed.clear();
    this.publish();
  }

  private run(work: () => Promise<void>) {
    const generation = this.generation;
    this.queue = this.queue
      .then(() => (generation === this.generation ? work() : undefined))
      .catch((error: unknown) => console.warn("encryption:", error instanceof Error ? error.message : "failed"));
  }

  /** Waits for the work queued so far; for tests. */
  idle() {
    return this.queue;
  }

  private async apply(info: KeyCallInfo) {
    const before = this.call;
    this.call = info;
    if (!before) this.stops.push(this.deps.timers.every(500, () => this.publish()));
    for (const gone of before?.others.filter((o) => !info.others.some((n) => n.userId === o.userId)) ?? []) {
      this.opened.delete(gone.userId);
      for (const line of this.bad.keys()) if (line.startsWith(`${gone.userId}|`)) this.bad.delete(line);
      this.changed.delete(gone.userId);
    }
    this.publish();

    const leader = info.leaderId === this.deps.me();
    if (!this.key) {
      if (this.held) {
        const held = this.held;
        this.held = null;
        await this.receive(held);
      }
      const promoted = before !== null && before.leaderId !== info.leaderId;
      if (!this.key && leader) {
        // A page that takes over a call, or a new host that never got the key: somebody may hold one.
        const others = info.others.length > 0;
        if (others && !this.waiting && (promoted || (info.resumed && !before))) {
          this.waiting = true;
          this.ask();
          this.stops.push(this.deps.timers.after(ANSWER_WAIT, () => this.run(async () => void (this.key || (await this.newKey(this.unused(info.callId)))))));
        } else if (!this.waiting || !others) await this.newKey(this.unused(info.callId));
      } else if (!this.key && (!before || promoted)) this.ask();
    } else if (leader && before) {
      const left = before.others.some((o) => !info.others.some((n) => n.userId === o.userId));
      if (left || before.leaderId !== info.leaderId) await this.newKey(this.key.epoch + 1);
      else {
        const arrived = info.others.filter((o) => !before.others.some((b) => b.userId === o.userId && b.deviceId === o.deviceId));
        await this.sendKey(arrived);
      }
    } else if (this.held && this.held.from_user_id === info.leaderId) {
      const held = this.held;
      this.held = null;
      await this.receive(held);
    }
    await this.verify();
  }

  /** The first key number above every one seen in this call: others refuse a new key with an old number. */
  private unused(callId: string) {
    return (this.deps.memory.epoch(callId) ?? -1) + 1;
  }

  private async newKey(epoch: number) {
    this.install(epoch, crypto.getRandomValues(new Uint8Array(32)));
    await this.sendKey(this.call?.others ?? []);
  }

  private install(epoch: number, material: Uint8Array) {
    const previous = this.key;
    this.key = { epoch, material };
    if (this.call) this.deps.memory.note(this.call.callId, epoch);
    this.waiting = false;
    const index = epoch % 16;
    this.deps.frames.install(index, material);
    this.stopSwitch?.();
    this.stopAsk?.();
    if (!previous) this.deps.frames.use(index);
    else {
      this.stopSwitch = this.deps.timers.after(SWITCH_DELAY, () => this.deps.frames.use(index));
      this.stops.push(this.deps.timers.after(SWITCH_DELAY + KEEP_OLD, () => this.deps.frames.drop(previous.epoch % 16)));
    }
    this.publish();
  }

  private async deviceKey(userId: string, deviceId: string, fresh = false) {
    const at = `${userId}|${deviceId}`;
    if (!this.deviceKeys.has(at) || fresh) {
      for (const key of await this.deps.keysOf(userId)) this.deviceKeys.set(`${userId}|${key.device_id}`, key);
    }
    return this.deviceKeys.get(at);
  }

  private async sendKey(members: Member[]) {
    const call = this.call;
    const key = this.key;
    const identity = await this.deps.identity();
    if (!call || !key || !identity) return;
    const to: { device_id: string; envelope: Envelope }[] = [];
    for (const member of members) {
      if (!member.deviceId) continue; // away: it asks when it is back
      const theirs = await this.deviceKey(member.userId, member.deviceId);
      if (!theirs) continue;
      const route = { callId: call.callId, epoch: key.epoch, from: identity.deviceId, to: member.deviceId };
      to.push({ device_id: member.deviceId, envelope: await seal(route, fromBase64(theirs.ecdh_public), identity.sign.privateKey, key.material) });
    }
    if (to.length && this.call === call) this.deps.events.send("call.key.send", { call_id: call.callId, epoch: key.epoch, to });
  }

  /**
   * Whether this person is in the call with this device. The security code and the pinned keys cover exactly these,
   * so a key is given to and taken from nobody else: the server names senders and askers, and it is not trusted.
   */
  private isIn(call: KeyCallInfo, userId: string | undefined, deviceId: string | undefined) {
    return !!deviceId && call.others.some((o) => o.userId === userId && o.deviceId === deviceId);
  }

  private async answer(m: ServerMessage) {
    const call = this.call;
    if (!call || m.call_id !== call.callId || !this.key || !this.isIn(call, m.user_id, m.device_id)) return;
    await this.sendKey([{ userId: m.user_id!, deviceId: m.device_id }]);
    await this.verify();
  }

  private async receive(m: ServerMessage) {
    const call = this.call;
    if (!call || m.call_id !== call.callId) {
      this.held = m;
      return;
    }
    const identity = await this.deps.identity();
    if (!identity || m.epoch === undefined || !m.from_device || !m.from_user_id || !m.envelope) return;
    const fromLeader = m.from_user_id === call.leaderId;
    // Without a key (a reloaded page) the remembered number decides: an older key may be known to somebody removed.
    if (this.key ? m.epoch <= this.key.epoch : m.epoch < (this.deps.memory.epoch(call.callId) ?? -1)) return;
    if ((this.key && !fromLeader) || !this.isIn(call, m.from_user_id, m.from_device)) {
      this.held = m; // the snapshot naming the new host or this person's device may still be on its way
      return;
    }
    const route = { callId: call.callId, epoch: m.epoch, from: m.from_device, to: identity.deviceId };
    let material: Uint8Array | null = null;
    for (const fresh of [false, true]) {
      const theirs = await this.deviceKey(m.from_user_id, m.from_device, fresh);
      if (theirs) material = await open(route, m.envelope as Envelope, identity.ecdh.privateKey, fromBase64(theirs.sign_public));
      if (material) break;
    }
    if (!material || this.call?.callId !== call.callId) return;
    const takingOver = this.waiting && this.call.leaderId === this.deps.me();
    this.install(m.epoch, material);
    // Whoever made that key is no longer the host: a new one, as after any change of host.
    if (takingOver) await this.newKey(m.epoch + 1);
    // Opening it may have fetched a new public key for the sender, which has to be compared with the pinned one.
    await this.verify();
  }

  private ask() {
    if (!this.call || this.key) return;
    this.deps.events.send("call.key.request", { call_id: this.call.callId, id: newRequestId(), again: this.asked > 0 });
    const wait = ASK_AGAIN[Math.min(this.asked, ASK_AGAIN.length - 1)];
    this.asked++;
    this.stopAsk?.();
    this.stopAsk = this.deps.timers.after(wait, () => this.ask());
  }

  /** Remembers each person's key, notices a changed one and makes the security code. */
  private async verify() {
    const call = this.call;
    const identity = await this.deps.identity();
    if (!call || !identity) return;
    const prints = [await fingerprint(identity.ecdhPublic, identity.signPublic)];
    let complete = true;
    for (const member of call.others) {
      const key = member.deviceId ? await this.deviceKey(member.userId, member.deviceId) : undefined;
      if (!key) {
        complete = false;
        continue;
      }
      const print = await fingerprint(fromBase64(key.ecdh_public), fromBase64(key.sign_public));
      prints.push(print);
      const known = this.deps.pins.known(member.userId);
      if (!known.length) this.deps.pins.add(member.userId, print);
      else if (!known.includes(print)) this.changed.set(member.userId, print);
    }
    // With a device missing the code would differ from the others' for no bad reason, so none is shown.
    this.code = complete && call.others.length ? await securityCode(call.callId, prints) : null;
    if (this.call === call) this.publish();
  }

  private report(report: FrameReport) {
    const call = this.call;
    if (!call) return;
    if (report.sent > 0) this.sent = true;
    const now = this.now();
    for (const [key, { ok, bad }] of Object.entries(report.in)) {
      const [id, kind = ""] = key.split("|");
      const seat = id.startsWith("seat:") ? Number(id.slice(5)) : null;
      const userId = (seat === null ? call.others[0] : call.others.find((o) => o.seat === seat))?.userId;
      if (!userId) continue;
      const line = `${userId}|${kind}`;
      if (ok > 0) {
        this.opened.add(userId);
        this.bad.delete(line);
        if (![...this.bad.keys()].some((l) => l.startsWith(`${userId}|`))) this.reasked.delete(userId);
      } else if (bad > 0) this.bad.set(line, { since: this.bad.get(line)?.since ?? now, last: now });
    }
    this.publish();
  }

  private publish() {
    const call = this.call;
    if (!call) return;
    const now = this.now();
    for (const [line, failure] of this.bad) if (now - failure.last > FORGET_FAILURE) this.bad.delete(line);
    const userOf = (line: string) => line.split("|")[0];
    const cannot = [...new Set([...this.bad].filter(([, f]) => now - f.since >= FAIL_AFTER).map(([line]) => userOf(line)))];
    const failing = new Set([...this.bad.keys()].map(userOf));
    const fresh = cannot.filter((userId) => !this.reasked.has(userId));
    if (fresh.length) {
      // The key may be the wrong one: asked for once more.
      fresh.forEach((userId) => this.reasked.add(userId));
      this.deps.events.send("call.key.request", { call_id: call.callId, id: newRequestId(), again: true });
    }
    const all = call.others.length > 0 && call.others.every((o) => this.opened.has(o.userId) && !failing.has(o.userId));
    const state: LockState = cannot.length
      ? "cannot_decrypt"
      : this.changed.size
        ? "unverified"
        : this.key && this.sent && all
          ? "encrypted"
          : "securing";
    const next: Lock = { state, cannot, changed: [...this.changed.keys()], code: this.code };
    if (JSON.stringify(next) !== JSON.stringify(this.store.getState())) this.store.setState(next, true);
  }
}
