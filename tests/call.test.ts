import { describe, expect, it } from "vitest";
import { MediaPermissionError } from "../src/lib/media-engine";
import type { CallView, Connection } from "../src/lib/types";
import { CallController } from "../src/stores/call-controller";
import { MediaController } from "../src/stores/media-controller";
import { FakeEngine, fakeEvents, fakeSfu, settle, ticket } from "./fakes";

const peer: Connection = { id: "u2", display_name: "Ravi" };

function setup(options: { publishers?: () => string[]; failOpen?: Error; ended?: string } = {}) {
  const t = fakeEvents();
  const engines: FakeEngine[] = [];
  const { sfu, log } = fakeSfu(options.publishers);
  const media = new MediaController(
    sfu,
    () => {
      const engine = new FakeEngine(options.failOpen);
      engines.push(engine);
      return engine;
    },
    t.timers,
    () => t.timers.now,
  );
  const getCall = async () => ({ end_reason: options.ended ?? "completed" }) as CallView;
  const call = new CallController(t.events, getCall, media, t.timers);
  const state = () => call.store.getState().call;
  const server = async (message: Record<string, unknown>) => {
    t.socket().server(message);
    await settle();
  };
  return { ...t, call, media, engines, sfuLog: log, state, server };
}

async function startCall(t: ReturnType<typeof setup>) {
  await t.connect();
  const calling = t.call.call(peer);
  const request = t.socket().last("call.start")!;
  await t.server({ type: "call.state", reply_to: request.id, call_id: "c1", state: "ringing" });
  await calling;
}

async function ringMe(t: ReturnType<typeof setup>) {
  await t.connect();
  await t.server({ type: "call.incoming", call_id: "c1", from: peer });
}

describe("calls", () => {
  it("rings, joins the media with the ticket, and ends", async () => {
    const t = setup();
    await startCall(t);
    await t.server({ type: "call.ringing", call_id: "c1" });
    expect(t.state()).toMatchObject({ kind: "ongoing", call: { peerRinging: true, incoming: false } });

    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    expect(t.sfuLog).toEqual(["publish room1", "subscribe them", "select sub"]);
    expect(t.media.store.getState()).toMatchObject({ status: "joined", remote: { name: "remote" } });

    await t.server({ type: "call.state", call_id: "c1", state: "ended", end_reason: "completed" });
    expect(t.state()).toMatchObject({ kind: "over", reason: "completed" });
    expect(t.engines[0].closed).toBe(true);
    expect(t.media.store.getState().status).toBe("off");
  });

  it("tells the server it is ringing, and sends the right request for the red button", async () => {
    const t = setup();
    await ringMe(t);
    expect(t.socket().last("call.received")).toMatchObject({ call_id: "c1" });
    void t.call.hangUp();
    expect(t.socket().last("call.decline")).toMatchObject({ call_id: "c1" });
  });

  it("cancels the call the server made after the person had already given up", async () => {
    const t = setup();
    await t.connect();
    const calling = t.call.call(peer);
    const request = t.socket().last("call.start")!;
    await t.call.hangUp();
    await t.server({ type: "call.state", reply_to: request.id, call_id: "c1", state: "ringing" });
    await calling;
    expect(t.state().kind).toBe("idle");
    expect(t.socket().last("call.cancel")).toMatchObject({ call_id: "c1" });
  });

  it("waits for the other side to send before subscribing", async () => {
    let publishers: string[] = [];
    const t = setup({ publishers: () => publishers });
    await startCall(t);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    await t.timers.advance(2_000);
    expect(t.sfuLog).toEqual(["publish room1"]);
    publishers = ["them"];
    await t.timers.advance(500);
    expect(t.sfuLog).toContain("subscribe them");
  });

  it("asks for a new ticket and joins again when the connection fails", async () => {
    const t = setup();
    await startCall(t);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    t.engines[0].onFailed?.();
    expect(t.media.store.getState().status).toBe("retrying");
    await t.timers.advance(2_000);
    expect(t.socket().last("call.media")).toMatchObject({ call_id: "c1" });
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    expect(t.engines).toHaveLength(2);
    expect(t.engines[0].closed).toBe(true);
  });

  it("does not join twice for the same room, and does for a new one", async () => {
    const t = setup();
    await startCall(t);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    expect(t.engines).toHaveLength(1);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket("room2") });
    expect(t.engines).toHaveLength(2);
  });

  it("says so, without retrying, when the camera is not allowed", async () => {
    const t = setup({ failOpen: new MediaPermissionError() });
    await startCall(t);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    await t.timers.advance(10_000);
    expect(t.media.store.getState().status).toBe("denied");
    expect(t.engines).toHaveLength(1);
  });

  it("keeps mute across a rejoin and tells the other side", async () => {
    const t = setup();
    await startCall(t);
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket() });
    t.call.toggleMute();
    expect(t.socket().last("peer.state")).toMatchObject({ muted: true, camera_off: false });
    await t.server({ type: "call.accepted", call_id: "c1", media: ticket("room2") });
    expect(t.engines[1].log).toContain("open muted=true cameraOff=false");
  });

  it("shows the call from the snapshot after a reload and asks for a ticket", async () => {
    const t = setup();
    await t.connect({ id: "c9", state: "active", role: "callee", peer });
    expect(t.state()).toMatchObject({ kind: "ongoing", call: { id: "c9", incoming: true, phase: "active" } });
    expect(t.socket().last("call.media")).toMatchObject({ call_id: "c9" });
  });

  it("learns why a call ended while it was disconnected", async () => {
    const t = setup({ ended: "dropped" });
    await startCall(t);
    t.socket().onclose?.({ code: 1006 });
    await t.timers.advance(500);
    t.socket().onopen?.();
    await t.server({ type: "hello.ok", open_call: null });
    expect(t.state()).toMatchObject({ kind: "over", reason: "dropped" });
  });

  it("ignores a second incoming call while one is on screen", async () => {
    const t = setup();
    await ringMe(t);
    await t.server({ type: "call.incoming", call_id: "c2", from: { id: "u3", display_name: "Other" } });
    expect(t.state()).toMatchObject({ call: { id: "c1" } });
  });
});
