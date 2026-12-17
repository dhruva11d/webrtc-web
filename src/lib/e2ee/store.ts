import { newIdentity, toBase64, type Identity } from "./envelope";

export type DeviceKey = { device_id: string; ecdh_public: string; sign_public: string };

export type KeyApi = {
  e2eeKeys(userId: string): Promise<DeviceKey[]>;
  registerKeys(key: DeviceKey): Promise<unknown>;
};

/** The first fingerprint seen for each person, to notice when it changes. */
export interface Pins {
  known(userId: string): string[];
  add(userId: string, fingerprint: string): void;
}

export function browserPins(me: () => string | null): Pins {
  const read = (): Record<string, string[]> => {
    try {
      return JSON.parse(localStorage.getItem(`call.pins.${me()}`) ?? "{}") as Record<string, string[]>;
    } catch {
      return {};
    }
  };
  return {
    known: (userId) => read()[userId] ?? [],
    add: (userId, print) => {
      const all = read();
      all[userId] = [...new Set([...(all[userId] ?? []), print])].slice(-5);
      localStorage.setItem(`call.pins.${me()}`, JSON.stringify(all));
    },
  };
}

/**
 * Which calls this browser has seen encrypted, and the highest key number it has seen in each (-1: none yet). No key
 * is kept. It outlives a reload, so that the server cannot use one to replay an old key or to call the call plain.
 */
export interface CallMemory {
  epoch(callId: string): number | undefined;
  note(callId: string, epoch: number): void;
}

export function browserMemory(me: () => string | null): CallMemory {
  const read = (): [string, number][] => {
    try {
      const saved: unknown = JSON.parse(localStorage.getItem(`call.e2ee.calls.${me()}`) ?? "[]");
      return Array.isArray(saved) ? (saved as [string, number][]) : [];
    } catch {
      return [];
    }
  };
  return {
    epoch: (callId) => read().find(([id]) => id === callId)?.[1],
    note: (callId, epoch) => {
      const rest = read().filter(([id]) => id !== callId);
      localStorage.setItem(`call.e2ee.calls.${me()}`, JSON.stringify([...rest, [callId, epoch]].slice(-50)));
    },
  };
}

const done = <T>(request: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function identities(mode: IDBTransactionMode) {
  const request = indexedDB.open("call-e2ee", 1);
  request.onupgradeneeded = () => request.result.createObjectStore("identity");
  const db = await done(request);
  return db.transaction("identity", mode).objectStore("identity");
}

/** This browser's keys for one person, made at first use. Null if they cannot be made or registered. */
export function identityProvider(api: KeyApi, me: () => string | null): () => Promise<Identity | null> {
  let cached: { userId: string; identity: Promise<Identity | null> } | null = null;

  const load = async (userId: string) => {
    let identity = (await done((await identities("readonly")).get(userId))) as Identity | undefined;
    if (!identity) {
      identity = await newIdentity(crypto.randomUUID());
      // A transaction cannot wait for key generation, so a new one. `add` fails if another tab was first.
      try {
        await done((await identities("readwrite")).add(identity, userId));
      } catch {
        identity = (await done((await identities("readonly")).get(userId))) as Identity;
      }
    }
    const mine = await api.e2eeKeys(userId);
    const key = { device_id: identity.deviceId, ecdh_public: toBase64(identity.ecdhPublic), sign_public: toBase64(identity.signPublic) };
    if (!mine.some((k) => k.device_id === key.device_id && k.sign_public === key.sign_public)) await api.registerKeys(key);
    return identity;
  };

  return () => {
    const userId = me();
    if (!userId) return Promise.resolve(null);
    if (cached?.userId !== userId) {
      const identity = load(userId).catch(() => {
        cached = null; // tried again at the next connection
        return null;
      });
      cached = { userId, identity };
    }
    return cached.identity;
  };
}
