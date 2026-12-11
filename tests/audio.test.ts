import { describe, expect, it } from "vitest";
import { askForAudioResends } from "../src/lib/audio-sdp";
import { createStatsReader, type StatRow } from "../src/lib/stats";

const offer = [
  "m=audio 9 UDP/TLS/RTP/SAVPF 63 111",
  "a=rtpmap:63 red/48000/2",
  "a=rtpmap:111 opus/48000/2",
  "a=rtcp-fb:111 transport-cc",
  "m=video 9 UDP/TLS/RTP/SAVPF 98",
  "a=rtpmap:98 red/90000",
  "",
].join("\r\n");

describe("asking for lost audio to be resent", () => {
  it("adds it to the voice codecs only, once", () => {
    const asked = askForAudioResends(offer);
    expect(asked.match(/a=rtcp-fb:\d+ nack/g)).toEqual(["a=rtcp-fb:63 nack", "a=rtcp-fb:111 nack"]);
    expect(askForAudioResends(asked)).toBe(asked);
  });
});

describe("voice statistics", () => {
  it("shows how much sound had to be guessed", () => {
    const read = createStatsReader();
    const row = (timestamp: number, samples: number, concealed: number): StatRow => ({
      id: "a1",
      type: "inbound-rtp",
      kind: "audio",
      timestamp,
      bytesReceived: timestamp * 8,
      totalSamplesReceived: samples,
      concealedSamples: concealed,
      packetsLost: 7,
      jitterBufferDelay: samples / 1000,
      jitterBufferEmittedCount: samples / 100,
    });
    read([], [row(1000, 0, 0)]);
    expect(read([], [row(2000, 48_000, 960)])).toEqual(["voice 64 kbps guessed 2.0% lost 7 buffer 100 ms"]);
  });
});
