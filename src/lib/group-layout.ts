// Which people get the three big tiles (webrtc-call-app/docs/group-call/07 section 4). No clock and no randomness:
// the phone app has the same function and both run the same vectors.

export const TILES = 3;
const PROMOTE_GAP = 3000;
const SPOKE_KEEP = 3000;

export type Person = { id: string; joinedAt: number; seat: number; lastSpokeAt: number };
export type LayoutState = { visible: string[]; lastPromoteAt: number };
export type Layout = {
  visible: string[];
  overflow: string[];
  /** Somebody speaking who is not in a tile. */
  speakerHidden: string | null;
  state: LayoutState;
};

export const NO_LAYOUT: LayoutState = { visible: [], lastPromoteAt: 0 };

export function layout(
  people: Person[],
  pinned: string | null,
  dominant: string | null,
  active: string[],
  before: LayoutState,
  now: number,
): Layout {
  const ordered = [...people].sort((a, b) => a.joinedAt - b.joinedAt || a.seat - b.seat);
  const ids = ordered.map((p) => p.id);
  const has = (id: string | null): id is string => id !== null && ids.includes(id);
  let lastPromoteAt = before.lastPromoteAt;

  if (ids.length <= TILES) {
    const visible = has(pinned) ? [pinned, ...ids.filter((id) => id !== pinned)] : ids;
    return { visible, overflow: [], speakerHidden: null, state: { visible, lastPromoteAt } };
  }

  const visible = before.visible.filter(has).slice(0, TILES);
  for (const id of ids) {
    if (visible.length >= TILES) break;
    if (!visible.includes(id)) visible.push(id);
  }
  /** The visible person who spoke longest ago and may be replaced; -1 when all of them just spoke. */
  const victim = (spare: string | null) => {
    let found = -1;
    let oldest = Infinity;
    let joined = -Infinity;
    visible.forEach((id, i) => {
      const person = ordered.find((p) => p.id === id)!;
      if (id === spare || now - person.lastSpokeAt < SPOKE_KEEP) return;
      if (person.lastSpokeAt < oldest || (person.lastSpokeAt === oldest && person.joinedAt >= joined)) {
        [found, oldest, joined] = [i, person.lastSpokeAt, person.joinedAt];
      }
    });
    return found;
  };

  if (has(pinned)) {
    if (!visible.includes(pinned)) {
      const out = victim(null);
      visible[out < 0 ? TILES - 1 : out] = pinned;
    }
    const at = visible.indexOf(pinned);
    [visible[0], visible[at]] = [visible[at], visible[0]];
  }
  if (has(dominant) && !visible.includes(dominant) && now - lastPromoteAt >= PROMOTE_GAP) {
    const out = victim(has(pinned) ? pinned : null);
    if (out >= 0) {
      visible[out] = dominant;
      lastPromoteAt = now;
    }
  }

  const overflow = ids.filter((id) => !visible.includes(id));
  const speakerHidden = [dominant, ...active].find((id) => id !== null && overflow.includes(id)) ?? null;
  return { visible, overflow, speakerHidden, state: { visible, lastPromoteAt } };
}
