import { describe, expect, it } from "vitest";
import { ApiError, NetworkError, SignedOutError } from "../src/lib/errors";
import type { Http } from "../src/lib/http";
import { type Lock, SessionManager, type SessionStore } from "../src/lib/session";
import type { Session } from "../src/lib/types";

const NOW = Date.parse("2026-01-01T00:00:00Z");

const session = (n: number, expiresInSeconds = 900): Session => ({
  access_token: `access${n}`,
  access_expires_at: new Date(NOW + expiresInSeconds * 1000).toISOString(),
  refresh_token: `refresh${n}`,
  user: { id: "u1", username: "asha", display_name: "Asha" },
});

function setup(saved: Session | null, respond: (path: string) => unknown = () => session(2)) {
  let stored = saved;
  const store: SessionStore = {
    load: () => stored,
    save: (s) => void (stored = s),
    clear: () => void (stored = null),
  };
  const calls: { path: string; body: unknown }[] = [];
  const http: Http = async (_method, path, options) => {
    calls.push({ path, body: options?.body });
    const result = respond(path);
    if (result instanceof Error) throw result;
    return { data: result, headers: new Headers() };
  };
  // The same queue stands in for the browser's cross-tab lock.
  let queue: Promise<unknown> = Promise.resolve();
  const lock: Lock = (work) => {
    const run = queue.then(work);
    queue = run.catch(() => {});
    return run;
  };
  const make = () => new SessionManager(http, store, lock, () => NOW);
  return { make, calls, stored: () => stored };
}

const refreshes = (calls: { path: string }[]) => calls.filter((c) => c.path === "/v1/session/refresh").length;

describe("SessionManager", () => {
  it("shares one refresh between callers and saves the new token", async () => {
    const t = setup(session(1, 5));
    const manager = t.make();
    manager.current = t.stored();
    const tokens = await Promise.all([manager.accessToken(), manager.accessToken()]);
    expect(tokens).toEqual(["access2", "access2"]);
    expect(refreshes(t.calls)).toBe(1);
    expect(t.stored()?.refresh_token).toBe("refresh2");
  });

  it("does not send an old refresh token when another tab already used it", async () => {
    const t = setup(session(1, 5));
    const first = t.make();
    const second = t.make();
    first.current = second.current = t.stored();
    await Promise.all([first.accessToken(), second.accessToken()]);
    expect(refreshes(t.calls)).toBe(1);
    expect(second.current?.refresh_token).toBe("refresh2");
  });

  it("signs out when the server has ended the login", async () => {
    const t = setup(session(1, 5), () => new ApiError(401, "invalid_refresh"));
    const manager = t.make();
    expect(await manager.restore()).toBeNull();
    expect(t.stored()).toBeNull();
  });

  it("keeps the login when there is no network", async () => {
    const t = setup(session(1, 5), () => new NetworkError());
    const manager = t.make();
    expect((await manager.restore())?.refresh_token).toBe("refresh1");
    expect(t.stored()).not.toBeNull();
  });

  it("replaces a refused token and tries once more", async () => {
    const t = setup(session(1));
    const manager = t.make();
    await manager.restore();
    const seen: string[] = [];
    const result = await manager.authed(async (token) => {
      seen.push(token);
      if (token === "access1") throw new ApiError(401, "unauthorized");
      return "done";
    });
    expect(result).toBe("done");
    expect(seen).toEqual(["access1", "access2"]);
  });

  it("signs out when even the fresh token is refused", async () => {
    const t = setup(session(1));
    const manager = t.make();
    await manager.restore();
    const refused = manager.authed(async () => {
      throw new ApiError(401, "unauthorized");
    });
    await expect(refused).rejects.toBeInstanceOf(SignedOutError);
    expect(manager.current).toBeNull();
  });

  it("follows a sign-out made in another tab", async () => {
    const t = setup(session(1));
    const here = t.make();
    const there = t.make();
    await here.restore();
    await there.restore();
    const seen: (Session | null)[] = [];
    here.subscribe((s) => seen.push(s));
    await there.logout();
    here.sync();
    expect(seen).toEqual([null]);
  });
});
