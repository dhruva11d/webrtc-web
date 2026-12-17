import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fingerprint, fromBase64, newIdentity, open, seal, securityCode, type Identity } from "../src/lib/e2ee/envelope";
import { FRAME_SALT, type FrameKeys, type FrameReport } from "../src/lib/e2ee/frames";
import { KeyManager, SWITCH_DELAY, type KeyCallInfo } from "../src/lib/e2ee/key-manager";
import type { Pins } from "../src/lib/e2ee/store";
import type { CallView, ServerMessage } from "../src/lib/types";
import { CallController } from "../src/stores/call-controller";
import type { MediaController } from "../src/stores/media-controller";
import { fakeEvents, FakeTimers, settle } from "./fakes";

// The server repository holds the vectors; a copy is kept here (tests/e2ee_vectors.json).
const vectors = JSON.parse(readFileSync("tests/e2ee_vectors.json", "utf8"));
const hex = (text: string) => Uint8Array.from(text.match(/../g)!, (b) => parseInt(b, 16));

type FrameCrypto = {
  derive(material: Uint8Array, salt: string): Promise<CryptoKey>;
  sealFrame(key: CryptoKey, index: number, iv: Uint8Array, data: Uint8Array, clear: number): Promise<Uint8Array>;
  openFrame(keys: Map<number, CryptoKey>, data: Uint8Array, clear: number): Promise<Uint8Array | null>;
};

function worker(): FrameCrypto {
  const self: { frameCrypto?: FrameCrypto } = {};
  new Function("self", readFileSync("public/e2ee-worker.js", "utf8"))(self);
  return self.frameCrypto!;
}

describe("frame encryption", () => {
  it("writes and reads the shared frame vector, and nothing else", async () => {
    const { derive, sealFrame, openFrame } = worker();
    for (const v of vectors.vectors) {
      const key = await derive(hex(v.material_hex), vectors.salt);
      const sealed = await sealFrame(key, v.key_index, hex(v.iv_hex), hex(v.plain_hex), v.clear);
      expect(sealed).toEqual(hex(v.sealed_hex));
      expect(await openFrame(new Map([[v.key_index, key]]), sealed, v.clear)).toEqual(hex(v.plain_hex));
      const changed = sealed.slice();
      changed[1] ^= 1; // a clear byte: covered by the tag
      expect(await openFrame(new Map([[v.key_index, key]]), changed, v.clear)).toBeNull();
      expect(await openFrame(new Map(), sealed, v.clear)).toBeNull();
      expect(await openFrame(new Map([[v.key_index, key]]), hex(v.plain_hex), v.clear)).toBeNull();
    }
    expect(vectors.app_salt).toBe(FRAME_SALT);
  });
});

describe("key envelope", () => {
  it("opens the shared vector only for its route", async () => {
    const v = vectors.envelope;
    const pub = fromBase64(v.recipient.public);
    const url = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64url");
    const mine = await crypto.subtle.importKey(
      "jwk",
      { kty: "EC", crv: "P-256", d: url(fromBase64(v.recipient.d)), x: url(pub.slice(1, 33)), y: url(pub.slice(33)) },
      { name: "ECDH", namedCurve: "P-256" },
      false,
      ["deriveBits"],
    );
    const route = { callId: v.call_id, epoch: v.epoch, from: v.from_device, to: v.to_device };
    const sender = fromBase64(v.sender_sign.public);
    expect(await open(route, v.sealed, mine, sender)).toEqual(fromBase64(v.call_key));
    expect(await open({ ...route, epoch: v.epoch + 1 }, v.sealed, mine, sender)).toBeNull();
    expect(await open({ ...route, to: v.from_device }, v.sealed, mine, sender)).toBeNull();
  });

  it("round trips, and refuses another sender's signature", async () => {
    const [a, b, other] = [await newIdentity("a"), await newIdentity("b"), await newIdentity("c")];
    const route = { callId: "call", epoch: 1, from: "a", to: "b" };
    const key = crypto.getRandomValues(new Uint8Array(32));
    const envelope = await seal(route, b.ecdhPublic, a.sign.privateKey, key);
    expect(await open(route, envelope, b.ecdh.privateKey, a.signPublic)).toEqual(key);
    expect(await open(route, envelope, b.ecdh.privateKey, other.signPublic)).toBeNull();
    expect(JSON.stringify(envelope).length).toBeLessThan(1024);
  });

  it("makes the shared fingerprints and security code", async () => {
    const v = vectors.security_code;
    const prints = [];
    for (const d of v.devices) {
      const print = await fingerprint(fromBase64(d.ecdh_public), fromBase64(d.sign_public));
      expect(print).toBe(d.fingerprint);
      prints.push(print);
    }
    expect(await securityCode(v.call_id, prints)).toBe(v.code);
    expect(await securityCode(v.call_id, [...prints].reverse())).toBe(v.code);
  });
});

/** A small server: it relays call.key messages between pages, as the real one does. */
function world() {
  /** Device keys the server hands out beside the real ones. */
  const extra = new Map<string, Identity[]>();
  /** What each person's browser keeps across a reload. */
  const memories = new Map<string, Map<string, number>>();
  const delivered: { to: string; message: ServerMessage }[] = [];
  let silent = false;
  const timers = new FakeTimers();
  const pages = new Map<string, Page>();
  const directory = new Map<string, Identity>();
  let callId = "call-1";

  class Page {
    sent: Record<string, unknown>[] = [];
    used: number[] = [];
    installed = new Map<number, Uint8Array>();
    report: (r: FrameReport) => void = () => {};
    listeners: ((m: ServerMessage) => void)[] = [];
    pinned = new Map<string, string[]>();
    manager: KeyManager;

    constructor(readonly id: string) {
      const frames: FrameKeys = {
        install: (i, material) => void this.installed.set(i, material),
        use: (i) => void this.used.push(i),
        drop: (i) => void this.installed.delete(i),
        reset: () => (this.installed.clear(), void (this.used = [])),
        onReport: (l) => (this.report = l),
      };
      const pins: Pins = {
        known: (u) => this.pinned.get(u) ?? [],
        add: (u, p) => void this.pinned.set(u, [...(this.pinned.get(u) ?? []), p]),
      };
      this.manager = new KeyManager({
        events: {
          onMessage: (l) => {
            this.listeners.push(l);
            return () => true;
          },
          send: (type, fields = {}) => void this.relay(type, fields),
        },
        identity: async () => directory.get(this.id)!,
        keysOf: async (userId) => {
          const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
          const known = directory.get(userId);
          return [...(known ? [known] : []), ...(extra.get(userId) ?? [])].map((d) => ({
            device_id: d.deviceId,
            ecdh_public: b64(d.ecdhPublic),
            sign_public: b64(d.signPublic),
          }));
        },
        pins,
        memory: {
          epoch: (call) => memories.get(this.id)!.get(call),
          note: (call, epoch) => void memories.get(this.id)!.set(call, epoch),
        },
        frames,
        timers,
        me: () => this.id,
        now: () => timers.now,
      });
    }

    private relay(type: string, fields: Record<string, unknown>) {
      this.sent.push({ type, ...fields });
      if (silent || pages.get(this.id) !== this) return;
      if (type === "call.key.send") {
        for (const to of fields.to as { device_id: string; envelope: unknown }[]) {
          const target = [...pages.values()].find((p) => directory.get(p.id)!.deviceId === to.device_id);
          const message = {
            type: "call.key",
            call_id: fields.call_id as string,
            epoch: fields.epoch as number,
            from_device: directory.get(this.id)!.deviceId,
            from_user_id: this.id,
            envelope: to.envelope,
          } as ServerMessage;
          if (target) delivered.push({ to: target.id, message });
          target?.deliver(message);
        }
      }
      if (type === "call.key.request") {
        for (const p of pages.values()) {
          if (p !== this) p.deliver({ type: "call.key.needed", call_id: fields.call_id as string, user_id: this.id, device_id: directory.get(this.id)!.deviceId });
        }
      }
    }

    deliver(m: ServerMessage) {
      this.listeners.forEach((l) => l(m));
    }

    update(leader: string, others: string[], resumed = false) {
      const info: KeyCallInfo = {
        callId,
        leaderId: leader,
        resumed,
        others: others.map((id, i) => ({ userId: id, deviceId: directory.get(id)!.deviceId, seat: i })),
      };
      this.manager.update(info);
    }

    get key() {
      return this.installed.get(this.used.at(-1) ?? -1);
    }
  }

  const page = async (id: string) => {
    directory.set(id, await newIdentity(`device-${id}`));
    memories.set(id, new Map());
    const p = new Page(id);
    pages.set(id, p);
    return p;
  };
  /** The same browser with the page loaded again: same device keys and storage, nothing in memory. */
  const reload = (id: string) => {
    pages.get(id)!.manager.end();
    const p = new Page(id);
    pages.set(id, p);
    return p;
  };
  /** Lets the queued work and the crypto promises finish. */
  const settle = async () => {
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => setTimeout(resolve, 2));
      await Promise.all([...pages.values()].map((p) => p.manager.idle()));
    }
  };
  return {
    timers,
    page,
    settle,
    pages,
    extra,
    reload,
    delivered,
    silence: () => void (silent = true),
    speak: () => void (silent = false),
    identity: (id: string) => directory.get(id)!,
    replace: (id: string, identity: Identity) => void directory.set(id, identity),
    setCall: (id: string) => (callId = id),
  };
}

describe("KeyManager", () => {
  it("gives everybody the host's key, shows encrypted only after frames were opened, and changes it when somebody leaves", async () => {
    const w = world();
    const [host, b, c] = [await w.page("host"), await w.page("bea"), await w.page("cal")];
    host.update("host", []);
    await w.settle();
    expect(host.used).toEqual([0]);
    expect(host.manager.store.getState().state).toBe("securing");

    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    host.update("host", ["bea", "cal"]);
    b.update("host", ["host", "cal"]);
    c.update("host", ["host", "bea"]);
    await w.settle();
    expect(b.key).toEqual(host.key);
    expect(c.key).toEqual(host.key);

    // the key alone is not enough: this page must have sent and opened frames from everybody
    expect(host.manager.store.getState().state).toBe("securing");
    host.report({ sent: 3, in: { "seat:0": { ok: 2, bad: 0 } } });
    expect(host.manager.store.getState().state).toBe("securing");
    host.report({ sent: 3, in: { "seat:1": { ok: 2, bad: 0 } } });
    expect(host.manager.store.getState().state).toBe("encrypted");
    const code = host.manager.store.getState().code;
    expect(code).toMatch(/^\d{4}( \d{4}){5}$/);
    expect(b.manager.store.getState().code).toBe(code);

    // cal leaves: a new key, held by bea before anybody sends with it, and never by cal
    const old = host.key!;
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    expect(host.used).toEqual([0]); // not yet
    expect(b.installed.get(1)).toBeDefined();
    await w.timers.advance(SWITCH_DELAY);
    await w.settle();
    expect(host.used).toEqual([0, 1]);
    expect(b.key).toEqual(host.key);
    expect(host.key).not.toEqual(old);
    expect(c.installed.get(1)).toBeUndefined();
    await w.timers.advance(10_000);
    expect(host.installed.has(0)).toBe(false);
  });

  it("asks for the key after a reload, also when it is the host", async () => {
    const w = world();
    const [host, b] = [await w.page("host"), await w.page("bea")];
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    const key = host.key;

    host.manager.end();
    host.update("host", ["bea"], true);
    await w.settle();
    await w.timers.advance(SWITCH_DELAY);
    await w.settle();
    // bea answered, and the returning host made the next key from it
    expect(host.key).toBeDefined();
    expect(host.key).not.toEqual(key);
    expect(b.key).toEqual(host.key);
  });

  it("says when a person cannot be decrypted, and forgets everything at the end", async () => {
    const w = world();
    const [host, b] = [await w.page("host"), await w.page("bea")];
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    b.report({ sent: 1, in: { "seat:0": { ok: 0, bad: 4 } } });
    await w.timers.advance(2500);
    b.report({ sent: 1, in: { "seat:0": { ok: 0, bad: 4 } } });
    expect(b.manager.store.getState()).toMatchObject({ state: "cannot_decrypt", cannot: ["host"] });
    b.report({ sent: 1, in: { "seat:0": { ok: 5, bad: 0 } } });
    expect(b.manager.store.getState().state).toBe("encrypted");
    b.manager.end();
    expect(b.manager.store.getState().state).toBe("none");
    expect(b.installed.size).toBe(0);
  });

  it("does not let good video hide voice that cannot be opened", async () => {
    const w = world();
    const [host, b] = [await w.page("host"), await w.page("bea")];
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    const report = { sent: 1, in: { "seat:0|audio": { ok: 0, bad: 25 }, "seat:0|video": { ok: 5, bad: 0 } } };
    b.report(report);
    expect(b.manager.store.getState().state).toBe("securing");
    await w.timers.advance(2500);
    b.report(report);
    expect(b.manager.store.getState().state).toBe("cannot_decrypt");
    b.report({ sent: 1, in: { "seat:0|audio": { ok: 25, bad: 0 } } });
    expect(b.manager.store.getState().state).toBe("encrypted");
  });

  it("keeps a call encrypted when a later ticket leaves the flag out", async () => {
    const w = world();
    const { manager } = await w.page("me");
    const t = fakeEvents();
    const joined: (boolean | undefined)[] = [];
    const media = {
      join: async (_ticket: unknown, encrypted?: boolean) => void joined.push(encrypted),
      leave: () => {},
      store: { getState: () => ({ muted: false, cameraOff: false }) },
    } as unknown as MediaController;
    new CallController(t.events, async () => ({}) as CallView, media, t.timers, manager);
    await t.connect();
    const server = async (message: Record<string, unknown>) => {
      t.socket().server(message);
      await settle();
    };
    const accepted = { type: "call.accepted", call_id: "c1", media: { watch: ["asha"] } };

    await server({ type: "call.incoming", call_id: "c1", from: { id: "asha", display_name: "Asha" } });
    await server({ ...accepted, e2ee: true, leader_id: "asha" });
    await server(accepted);
    expect(joined).toEqual([true, true]);

    await server({ type: "call.state", call_id: "c1", state: "ended", end_reason: "completed" });
    expect(manager.covers("c1")).toBe(true);
  });

  it("takes no key from somebody who is not in the call, whatever the server delivers", async () => {
    const w = world();
    const b = await w.page("bea");
    await w.page("host");
    const evil = await newIdentity("device-evil");
    w.extra.set("evil", [evil]);
    b.update("host", ["host"]);
    await w.settle();
    const route = { callId: "call-1", epoch: 5, from: "device-evil", to: "device-bea" };
    const envelope = await seal(route, w.identity("bea").ecdhPublic, evil.sign.privateKey, new Uint8Array(32).fill(7));
    b.deliver({ type: "call.key", call_id: "call-1", epoch: 5, from_device: "device-evil", from_user_id: "evil", envelope } as ServerMessage);
    await w.settle();
    expect(b.installed.size).toBe(0);
  });

  it("gives the key to nobody but the device that is in the call", async () => {
    const w = world();
    const host = await w.page("host");
    await w.page("bea");
    host.update("host", ["bea"]);
    await w.settle();
    expect(host.key).toBeDefined();
    w.extra.set("bea", [await newIdentity("device-added-by-the-server")]);
    host.deliver({ type: "call.key.needed", call_id: "call-1", user_id: "bea", device_id: "device-added-by-the-server" });
    await w.settle();
    const receivers = host.sent.filter((m) => m.type === "call.key.send").flatMap((m) => (m.to as { device_id: string }[]).map((t) => t.device_id));
    expect(receivers).not.toContain("device-added-by-the-server");
  });

  it("warns when a key arrives signed by a new key of a person already seen", async () => {
    const w = world();
    const b = await w.page("bea");
    await w.page("host");
    b.update("host", ["host"]);
    await w.settle();
    expect(b.pinned.get("host")).toHaveLength(1);
    const swapped = await newIdentity("device-host");
    w.replace("host", swapped);
    const route = { callId: "call-1", epoch: 0, from: "device-host", to: "device-bea" };
    const envelope = await seal(route, w.identity("bea").ecdhPublic, swapped.sign.privateKey, new Uint8Array(32).fill(7));
    b.deliver({ type: "call.key", call_id: "call-1", epoch: 0, from_device: "device-host", from_user_id: "host", envelope } as ServerMessage);
    await w.settle();
    expect(b.manager.store.getState()).toMatchObject({ state: "unverified", changed: ["host"] });
  });

  it("does not take an old key replayed after a reload, which somebody who was removed still holds", async () => {
    const w = world();
    const [host, b, c] = [await w.page("host"), await w.page("bea"), await w.page("cal")];
    host.update("host", ["bea", "cal"]);
    b.update("host", ["host", "cal"]);
    c.update("host", ["host", "bea"]);
    await w.settle();
    const recorded = w.delivered.find((d) => d.to === "bea" && d.message.epoch === 0)!.message;
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    await w.timers.advance(SWITCH_DELAY);
    await w.settle();
    const current = host.key;

    w.silence();
    const again = w.reload("bea");
    again.update("host", ["host"], true);
    await w.settle();
    again.deliver(recorded);
    await w.settle();
    expect(again.installed.size).toBe(0);

    // the key that is really in use is still taken
    w.speak();
    await w.timers.advance(2500);
    await w.settle();
    expect(again.key).toEqual(current);
  });

  it("still knows after a reload that the call is encrypted", async () => {
    const w = world();
    const [host, b] = [await w.page("host"), await w.page("bea")];
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    const again = w.reload("bea");
    expect(again.manager.covers("call-1")).toBe(true);
    expect(again.manager.covers("some-other-call")).toBe(false);
  });

  it("a host that reloads and hears nothing in time makes a key the others will take", async () => {
    const w = world();
    const [host, b, c] = [await w.page("host"), await w.page("bea"), await w.page("cal")];
    host.update("host", ["bea", "cal"]);
    b.update("host", ["host", "cal"]);
    c.update("host", ["host", "bea"]);
    await w.settle();
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    await w.timers.advance(SWITCH_DELAY);
    await w.settle();

    w.silence();
    const again = w.reload("host");
    again.update("host", ["bea"], true);
    await w.settle();
    await w.timers.advance(2500);
    w.speak();
    await w.settle();
    await w.timers.advance(SWITCH_DELAY);
    await w.settle();
    expect(again.key).toBeDefined();
    expect(b.key).toEqual(again.key);
  });

  it("marks a changed security key as unverified until the person accepts it", async () => {
    const w = world();
    const [host, b] = [await w.page("host"), await w.page("bea")];
    b.pinned.set("host", ["a-fingerprint-seen-before"]);
    host.update("host", ["bea"]);
    b.update("host", ["host"]);
    await w.settle();
    b.report({ sent: 1, in: { "seat:0": { ok: 1, bad: 0 } } });
    expect(b.manager.store.getState()).toMatchObject({ state: "unverified", changed: ["host"] });
    b.manager.accept();
    expect(b.manager.store.getState().state).toBe("encrypted");
  });
});
