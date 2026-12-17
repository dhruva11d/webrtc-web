import { describe, expect, it } from "vitest";
import { connectionPath, type StatRow } from "../src/lib/stats";

const row = (type: string, id: string, more: Record<string, unknown> = {}) => ({ type, id, timestamp: 0, ...more }) as StatRow;

describe("connectionPath", () => {
  it("follows the chosen pair to the way this end sends, and says nothing before there is one", () => {
    const rows = [
      row("transport", "t", { selectedCandidatePairId: "p2" }),
      row("candidate-pair", "p1", { localCandidateId: "u", nominated: true, state: "succeeded" }),
      row("candidate-pair", "p2", { localCandidateId: "c" }),
      row("local-candidate", "u", { protocol: "udp" }),
      row("local-candidate", "c", { protocol: "tcp" }),
    ];
    expect(connectionPath(rows)).toBe("tcp");
    // a browser without a transport report: the nominated pair
    expect(connectionPath(rows.slice(1))).toBe("udp");
    expect(connectionPath([])).toBeNull();
  });
});
