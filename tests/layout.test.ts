import { describe, expect, it } from "vitest";
import { layout } from "../src/lib/group-layout";
import vectors from "./layout_vectors.json";

type Case = {
  name: string;
  others: string[];
  pinned?: string;
  dominant?: string;
  before?: string[];
  spoke?: Record<string, number>;
  promotedAgo?: number;
  visible: string[];
  overflow?: string[];
  speakerHidden?: string;
};

const NOW = 100_000;

describe("layout", () => {
  it.each(vectors.cases as unknown as Case[])("$name", (c) => {
    const people = c.others.map((id, i) => ({ id, joinedAt: i + 1, seat: i + 1, lastSpokeAt: c.spoke?.[id] !== undefined ? NOW - c.spoke[id] : 0 }));
    const out = layout(
      people,
      c.pinned ?? null,
      c.dominant ?? null,
      [],
      { visible: c.before ?? [], lastPromoteAt: c.promotedAgo !== undefined ? NOW - c.promotedAgo : 0 },
      NOW,
    );
    expect(out.visible).toEqual(c.visible);
    if (c.overflow) expect(out.overflow).toEqual(c.overflow);
    if (c.speakerHidden) expect(out.speakerHidden).toBe(c.speakerHidden);
    expect(out.visible.length).toBeLessThanOrEqual(3);
    expect([...out.visible, ...out.overflow].sort()).toEqual([...c.others].sort());
  });
});
