import { ApiError, NetworkError, SignedOutError } from "./errors";
import type { Http } from "./http";
import type { Session } from "./types";

export interface SessionStore {
  load(): Session | null;
  save(session: Session): void;
  clear(): void;
}

/** Runs one piece of work at a time, across every tab of this browser. */
export type Lock = <T>(work: () => Promise<T>) => Promise<T>;

export const SESSION_KEY = "call.session";

export const browserSessionStore: SessionStore = {
  load() {
    try {
      return JSON.parse(localStorage.getItem(SESSION_KEY) ?? "null") as Session | null;
    } catch {
      return null;
    }
  },
  save: (session) => localStorage.setItem(SESSION_KEY, JSON.stringify(session)),
  clear: () => localStorage.removeItem(SESSION_KEY),
};

export const browserLock: Lock = <T>(work: () => Promise<T>) =>
  navigator.locks ? (navigator.locks.request("call.refresh", work) as Promise<T>) : work();

/**
 * Owns the login. A refresh token works once, and using an old one ends the login: so refreshes run one at
 * a time across tabs, and whoever waited first looks whether another tab has already done the work.
 */
export class SessionManager {
  current: Session | null = null;
  private refreshing: Promise<Session> | null = null;
  private listeners = new Set<(session: Session | null) => void>();

  constructor(
    private http: Http,
    private store: SessionStore,
    private lock: Lock,
    private now: () => number = Date.now,
  ) {}

  subscribe(listener: (session: Session | null) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** The saved login at start, or null if there is none or the server has ended it. */
  async restore(): Promise<Session | null> {
    this.current = this.store.load();
    if (this.current && this.expiring(this.current)) {
      try {
        await this.refresh();
      } catch (error) {
        // No signal, or a server having a bad moment, is no reason to ask for the password again.
        if (!(error instanceof NetworkError || error instanceof ApiError)) return null;
      }
    }
    this.notify();
    return this.current;
  }

  /** Another tab changed the saved login: follow it, so a sign-out there is a sign-out here. */
  sync(): void {
    const saved = this.store.load();
    const sameUser = saved?.user.id === this.current?.user.id;
    this.current = saved;
    if (!sameUser) this.notify();
  }

  register(username: string, displayName: string, password: string) {
    return this.adopt("/v1/register", { username, display_name: displayName, password });
  }

  login(username: string, password: string) {
    return this.adopt("/v1/session", { username, password });
  }

  async logout(): Promise<void> {
    if (this.current) {
      try {
        await this.http("DELETE", "/v1/session", { token: await this.accessToken() });
      } catch {
        // Offline or already ended: this browser forgets the login either way.
      }
    }
    this.end();
  }

  async accessToken(): Promise<string> {
    if (!this.current) throw new SignedOutError();
    if (!this.expiring(this.current)) return this.current.access_token;
    return (await this.refresh()).access_token;
  }

  /** Runs `call` with a token. A refused token is refreshed and the call tried once more. */
  async authed<T>(call: (accessToken: string) => Promise<T>): Promise<T> {
    try {
      return await call(await this.accessToken());
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
    }
    const fresh = await this.refresh(true);
    try {
      return await call(fresh.access_token);
    } catch (error) {
      if (!isUnauthorized(error)) throw error;
      this.end();
      throw new SignedOutError();
    }
  }

  private expiring(session: Session): boolean {
    return Date.parse(session.access_expires_at) <= this.now() + 30_000;
  }

  /** `refused` means the server rejected the current token, so even an unexpired one must be replaced. */
  private refresh(refused = false): Promise<Session> {
    this.refreshing ??= this.lock(async () => {
      const mine = this.current;
      const saved = this.store.load();
      if (!mine || !saved || saved.user.id !== mine.user.id) {
        this.end();
        throw new SignedOutError();
      }
      if (saved.refresh_token !== mine.refresh_token) {
        this.current = saved;
        if (!this.expiring(saved) && !(refused && saved.access_token === mine.access_token)) return saved;
      }
      try {
        const { data } = await this.http("POST", "/v1/session/refresh", {
          body: { refresh_token: this.current!.refresh_token },
        });
        return this.save(data as Session);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 401) throw error;
        this.end();
        throw new SignedOutError();
      }
    }).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async adopt(path: string, body: Record<string, string>): Promise<Session> {
    const { data } = await this.http("POST", path, { body });
    const session = this.save(data as Session);
    this.notify();
    return session;
  }

  private save(session: Session): Session {
    this.store.save(session);
    this.current = session;
    return session;
  }

  private end() {
    this.store.clear();
    if (!this.current) return;
    this.current = null;
    this.notify();
  }

  private notify() {
    this.listeners.forEach((listener) => listener(this.current));
  }
}

const isUnauthorized = (error: unknown) => error instanceof ApiError && error.status === 401;
