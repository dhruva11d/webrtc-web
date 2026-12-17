/** A row of `RTCPeerConnection.getStats()`. */
export type StatRow = { type: string; id: string; timestamp: number } & Record<string, unknown>;

/**
 * How the media of one connection travels: "udp", or "tcp" when the network blocks UDP. null while nothing is chosen.
 */
export function connectionPath(rows: StatRow[]): string | null {
  const chosen = rows.find((r) => r.type === "transport")?.selectedCandidatePairId;
  const pair = rows.find(
    (r) => r.type === "candidate-pair" && (chosen ? r.id === chosen : r.nominated && r.state === "succeeded"),
  );
  const local = pair && rows.find((r) => r.id === pair.localCandidateId);
  return typeof local?.protocol === "string" ? local.protocol : null;
}

/** Turns browser statistics into a few lines. Rates need the previous reading, so it remembers it. */
export function createStatsReader() {
  let previous = new Map<string, StatRow>();

  return (sending: StatRow[], receiving: StatRow[]): string[] => {
    const now = new Map<string, StatRow>();
    const lines: string[] = [];

    const rate = (row: StatRow, field: string) => {
      const before = previous.get(row.id);
      if (!before || row.timestamp <= before.timestamp) return null;
      return ((num(row[field]) - num(before[field])) * 8) / (row.timestamp - before.timestamp);
    };
    const video = (rows: StatRow[], type: string) =>
      rows.filter((r) => r.type === type && r.kind === "video").sort((a, b) => num(a.frameWidth) - num(b.frameWidth));

    for (const row of [...sending, ...receiving]) now.set(row.id, row);

    for (const row of video(sending, "outbound-rtp")) {
      const kbps = rate(row, "bytesSent");
      lines.push(
        `send ${row.rid ?? "-"} ${size(row)} ${num(row.framesPerSecond)} fps ${fixed(kbps)} kbps limit=${row.qualityLimitationReason ?? "-"}`,
      );
    }
    for (const row of video(receiving, "inbound-rtp")) {
      const before = previous.get(row.id);
      const emitted = num(row.jitterBufferEmittedCount) - num(before?.jitterBufferEmittedCount);
      const delay = num(row.jitterBufferDelay) - num(before?.jitterBufferDelay);
      lines.push(`recv ${size(row)} ${num(row.framesPerSecond)} fps ${fixed(rate(row, "bytesReceived"))} kbps`);
      lines.push(
        `lost ${num(row.packetsLost)} freezes ${num(row.freezeCount)} buffer ${before && emitted > 0 ? Math.round((delay / emitted) * 1000) : "-"} ms`,
      );
    }
    // Concealed: sound the receiver had to guess because it did not arrive. This is what "robotic" is.
    for (const row of receiving.filter((r) => r.type === "inbound-rtp" && r.kind === "audio")) {
      const before = previous.get(row.id);
      const grew = (field: string) => num(row[field]) - num(before?.[field]);
      const samples = grew("totalSamplesReceived");
      const guessed = before && samples > 0 ? ((100 * grew("concealedSamples")) / samples).toFixed(1) : "-";
      const emitted = grew("jitterBufferEmittedCount");
      const buffer = before && emitted > 0 ? Math.round((grew("jitterBufferDelay") / emitted) * 1000) : "-";
      lines.push(
        `voice ${fixed(rate(row, "bytesReceived"))} kbps guessed ${guessed}% lost ${num(row.packetsLost)} buffer ${buffer} ms`,
      );
    }
    for (const row of sending.filter((r) => r.type === "outbound-rtp" && r.kind === "audio")) {
      lines.push(`voice sent ${fixed(rate(row, "bytesSent"))} kbps`);
    }
    const pair = sending.find((r) => r.type === "candidate-pair" && r.nominated && r.state === "succeeded");
    if (pair) {
      lines.push(`round trip ${Math.round(num(pair.currentRoundTripTime) * 1000)} ms`);
      // What the browser believes its upload can carry. When it falls, it stops sending the larger pictures.
      if (typeof pair.availableOutgoingBitrate === "number") {
        lines.push(`upload estimate ${Math.round(pair.availableOutgoingBitrate / 1000)} kbps`);
      }
    }

    const path = connectionPath(sending);
    if (path) lines.push(`path ${path}`);

    previous = now;
    return lines;
  };
}

const num = (value: unknown) => (typeof value === "number" ? value : 0);
const fixed = (value: number | null) => (value === null ? "-" : Math.round(value).toString());
const size = (row: StatRow) => (row.frameWidth ? `${row.frameWidth}x${row.frameHeight}` : "-");
