import { describe, expect, it } from "vitest";
import type { GroupEngine } from "../src/lib/group-engine";
import type { GroupTicket, Participant } from "../src/lib/types";
import { GroupController } from "../src/stores/group-controller";
import { fakeEvents, fakeSfu, settle, stream } from "./fakes";

class FakeGroupEngine implements GroupEngine {
  onFailed: GroupEngine["onFailed"] = null;
  onTrack: GroupEngine["onTrack"] = null;
  log: string[] = [];
  closed = false;
  async openLocalMedia() {
    return { stream: stream("local"), hasCamera: true };
  }
  async createPublishOffer() {
    return "offer";
  }
  async setPublishAnswer() {}
  async createDownlinkOffer() {
    return "down";
  }
  async setDownlinkAnswer() {}
  async setLayers(need: string[]) {
    this.log.push(`layers ${need.join("")}`);
  }
  setMuted() {}
  setCameraEnabled() {}
  async switchCamera() {
    return null;
  }
  tcp = false;
  async usesTcp() {
    return this.tcp;
  }
  async stats() {
    return [];
  }
  close() {
    this.closed = true;
  }
}

const person = (id: string, seat: number | null, status: Participant["status"] = "joined"): Participant => ({
  user_id: id,
  name: id.toUpperCase(),
  seat,
  status,
  muted: false,
  camera_off: false,
  joined_at: `2026-01-01T10:00:0${seat ?? 0}Z`,
  media: "connected",
});

const ticket: GroupTicket = { sfu_url: "x", token: "secret", room: "r1", publish_as: "me", seat: 0, slots: 10 };

describe("GroupController", () => {
  it("starts a call, sends and receives, asks for the three it shows, and follows the server", async () => {
    const t = fakeEvents();
    await t.connect();
    const { sfu, log } = fakeSfu();
    const engine = new FakeGroupEngine();
    const group = new GroupController(t.events, sfu, () => engine, t.timers, () => "me", () => t.timers.now);
    const call = () => group.store.getState().call;

    const started = group.start(["a", "b", "c", "d"]);
    const id = t.socket().last("call.start")!.id;
    t.socket().server({ type: "call.state", reply_to: id, call_id: "g1", state: "ringing", kind: "group" });
    await started;
    const people = [person("me", 0), person("a", 1), person("b", 2), person("c", 3), person("d", 4), person("e", null, "invited")];
    const snapshot = (version: number, participants: Participant[]) =>
      t.socket().server({ type: "call.participants", call_id: "g1", kind: "group", state: "active", version, host_id: "me", max: 10, participants });
    snapshot(2, people);
    t.socket().server({ type: "call.accepted", call_id: "g1", kind: "group", media: ticket });
    await settle();
    expect(group.store.getState().status).toBe("joined");
    expect(log).toEqual(["publish r1", "downlink r1", "want 1:main 2:main 3:main 4:hidden"]);

    t.socket().server({ type: "media.layers", call_id: "g1", need: ["q"] });
    expect(engine.log).toEqual(["layers q"]);

    // the fourth person starts speaking: they take a tile, and an older message changes nothing
    await t.timers.advance(4000);
    t.socket().server({ type: "call.speaking", call_id: "g1", seq: 5, dominant: "d", active: ["d"] });
    await t.timers.advance(1000);
    expect(group.store.getState().view?.visible).toContain("d");
    t.socket().server({ type: "call.speaking", call_id: "g1", seq: 4, dominant: "a", active: ["a"] });
    expect(group.store.getState().dominant).toBe("d");

    snapshot(1, [person("me", 0)]);
    expect(group.store.getState().view?.overflow).toHaveLength(1);

    t.socket().server({ type: "call.state", call_id: "g1", kind: "group", state: "ended", end_reason: "completed" });
    expect(call()).toEqual({ kind: "over", reason: "completed" });
    expect(engine.closed).toBe(true);
  });

  it("stays muted when a 1:1 call becomes a group call, also when it learns that on reconnecting", async () => {
    const t = fakeEvents();
    await t.connect();
    const { sfu } = fakeSfu();
    const engine = new FakeGroupEngine();
    const muted: boolean[] = [];
    engine.openLocalMedia = async (wasMuted?: boolean) => {
      muted.push(wasMuted ?? false);
      return { stream: stream("local"), hasCamera: true };
    };
    const group = new GroupController(t.events, sfu, () => engine, t.timers, () => "me", () => t.timers.now);
    group.carryOver(true, false);
    t.socket().server({
      type: "hello.ok",
      server_caps: ["group"],
      open_call: { call_id: "g3", kind: "group", state: "active", version: 1, host_id: "me", max: 10, participants: [person("me", 0)] },
    });
    t.socket().server({ type: "call.accepted", call_id: "g3", kind: "group", media: ticket });
    await settle();
    expect(muted).toEqual([true]);
    expect(group.store.getState().muted).toBe(true);
  });

  it("joins with a pasted link, and leaves the screen when the host removes them", async () => {
    const t = fakeEvents();
    await t.connect();
    const { sfu } = fakeSfu();
    const group = new GroupController(t.events, sfu, () => new FakeGroupEngine(), t.timers, () => "me", () => t.timers.now);
    await group.joinLink("https://web.example/join#nothing");
    expect(group.store.getState().call).toEqual({ kind: "idle", errorCode: "link_invalid" });

    const joined = group.joinLink("https://web.example/join#g4.SECRET");
    const sent = t.socket().last("call.join")!;
    expect(sent).toMatchObject({ call_id: "g4", link_token: "SECRET" });
    t.socket().server({ type: "call.state", reply_to: sent.id, call_id: "g4", state: "active", kind: "group" });
    await joined;
    expect(group.store.getState().call).toMatchObject({ kind: "in", callId: "g4" });

    t.socket().server({ type: "call.removed", call_id: "g4" });
    expect(group.store.getState().call).toEqual({ kind: "over", reason: "removed" });
  });

  it("is not pulled back into a call it left by a snapshot that was already on its way", async () => {
    const t = fakeEvents();
    await t.connect();
    const { sfu } = fakeSfu();
    const group = new GroupController(t.events, sfu, () => new FakeGroupEngine(), t.timers, () => "me", () => t.timers.now);
    const snapshot = () =>
      t.socket().server({ type: "call.participants", call_id: "g5", kind: "group", state: "active", version: 9, host_id: "me", max: 10, participants: [person("me", 0)] });
    snapshot();
    expect(group.store.getState().call.kind).toBe("in");
    group.leave();
    snapshot();
    expect(group.store.getState().call.kind).toBe("idle");
    t.socket().server({ type: "call.incoming", call_id: "g5", kind: "group", from: { id: "h", display_name: "H" }, others_count: 1 });
    expect(group.store.getState().call.kind).toBe("incoming");
  });

  it("rings, and joins nothing before the person accepts", async () => {
    const t = fakeEvents();
    await t.connect();
    const { sfu, log } = fakeSfu();
    const group = new GroupController(t.events, sfu, () => new FakeGroupEngine(), t.timers, () => "me", () => t.timers.now);
    t.socket().server({ type: "call.incoming", call_id: "g2", kind: "group", from: { id: "h", display_name: "H" }, others_count: 2 });
    t.socket().server({ type: "call.accepted", call_id: "other", kind: "group", media: ticket });
    await settle();
    expect(group.store.getState().call.kind).toBe("incoming");
    group.decline();
    expect(t.socket().last("call.decline")).toMatchObject({ call_id: "g2" });
    expect(log).toEqual([]);
  });
});
