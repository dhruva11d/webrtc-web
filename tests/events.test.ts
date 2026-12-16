import { describe, expect, it } from "vitest";
import { EventError, NotOnlineError } from "../src/lib/errors";
import { fakeEvents, settle } from "./fakes";

describe("EventsClient", () => {
  it("says hello with the token and is online only after hello.ok", async () => {
    const t = fakeEvents();
    t.events.start();
    await settle();
    t.socket().onopen?.();
    expect(t.socket().sent).toEqual([{ v: 1, type: "hello", access_token: "token", caps: ["group"] }]);
    expect(t.events.status).toBe("connecting");
    t.socket().server({ type: "hello.ok", open_call: null });
    expect(t.events.status).toBe("online");
  });

  it("matches a reply to its request, and reports a refusal", async () => {
    const t = fakeEvents();
    await t.connect();
    const ok = t.events.request("call.start", { to_user_id: "u2" }, "id1");
    t.socket().server({ type: "call.state", reply_to: "id1", call_id: "c1", state: "ringing" });
    await expect(ok).resolves.toMatchObject({ call_id: "c1" });
    const refused = t.events.request("call.start", { to_user_id: "u3" }, "id2");
    t.socket().server({ type: "error", reply_to: "id2", code: "not_connected" });
    await expect(refused).rejects.toEqual(new EventError("not_connected"));
  });

  it("pings every 15 s and reconnects when the server goes silent", async () => {
    const t = fakeEvents();
    await t.connect();
    await t.timers.advance(15_000);
    expect(t.socket().last("ping")).toBeDefined();
    const dead = t.socket();
    await t.timers.advance(31_000);
    expect(dead.closed).toBe(true);
    await t.timers.advance(500);
    expect(t.sockets).toHaveLength(2);
  });

  it("fails waiting requests when the socket drops, then reconnects", async () => {
    const t = fakeEvents();
    await t.connect();
    const waiting = t.events.request("call.accept", { call_id: "c1" });
    const failed = expect(waiting).rejects.toBeInstanceOf(NotOnlineError);
    t.socket().onclose?.({ code: 1006 });
    await failed;
    await t.timers.advance(500);
    expect(t.sockets).toHaveLength(2);
  });

  it("does not fight for the line after being replaced", async () => {
    const t = fakeEvents();
    await t.connect();
    t.socket().onclose?.({ code: 4001 });
    await t.timers.advance(60_000);
    expect(t.events.status).toBe("replaced");
    expect(t.sockets).toHaveLength(1);
  });
});
