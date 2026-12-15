import { describe, expect, it } from "vitest";
import { ApiError, NetworkError } from "../src/lib/errors";
import { createHttp } from "../src/lib/http";
import { createSfu } from "../src/lib/sfu-client";
import { createStatsReader, type StatRow } from "../src/lib/stats";
import { ticket } from "./fakes";

describe("http", () => {
  it("turns the server's error body into a code", async () => {
    const http = createHttp(async () => new Response('{"error":"own_code"}', { status: 400 }));
    await expect(http("POST", "/v1/invite/redeem")).rejects.toMatchObject(new ApiError(400, "own_code"));
  });

  it("reads the media server's plain-text refusal", async () => {
    const http = createHttp(async () => new Response("room is full\n", { status: 409 }));
    await expect(http("POST", "/simulcast")).rejects.toMatchObject({ code: "room_full" });
  });

  it("reports no answer as a network error", async () => {
    const http = createHttp(async () => {
      throw new TypeError("fetch failed");
    });
    await expect(http("GET", "/v1/connections")).rejects.toBeInstanceOf(NetworkError);
  });
});

describe("media server requests", () => {
  it("stay on this page's address and carry the ticket in the header", async () => {
    const seen: { url: string; authorization: string }[] = [];
    const sfu = createSfu(
      createHttp(async (url, init) => {
        seen.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization") ?? "" });
        return new Response('{"sdp":"answer"}', { headers: { "X-Sub-Id": "s1" } });
      }),
    );
    expect(await sfu.publish(ticket(), "offer")).toBe("answer");
    expect(await sfu.subscribe(ticket(), "them", "offer")).toEqual({ id: "s1", answerSdp: "answer" });
    expect(seen.map((s) => s.url)).toEqual([
      "/simulcast?room=room1&user=me",
      "/simulcast-sub?room=room1&from=them",
    ]);
    expect(seen.every((s) => s.authorization === "Bearer secret")).toBe(true);
  });
});

describe("statistics", () => {
  it("computes the bit rate from two readings", () => {
    const read = createStatsReader();
    const row = (timestamp: number, bytesSent: number): StatRow => ({
      id: "o1",
      type: "outbound-rtp",
      kind: "video",
      rid: "f",
      timestamp,
      bytesSent,
      frameWidth: 1280,
      frameHeight: 720,
      framesPerSecond: 30,
    });
    expect(read([row(1000, 0)], [])[0]).toContain("- kbps");
    expect(read([row(2000, 125_000)], [])[0]).toBe("send f 1280x720 30 fps 1000 kbps limit=-");
  });

  it("shows what the browser believes its upload can carry", () => {
    const read = createStatsReader();
    const pair: StatRow = {
      id: "p1",
      type: "candidate-pair",
      timestamp: 1000,
      nominated: true,
      state: "succeeded",
      currentRoundTripTime: 0.045,
      availableOutgoingBitrate: 2_400_000,
    };
    expect(read([pair], [])).toEqual(["round trip 45 ms", "upload estimate 2400 kbps"]);
  });
});
