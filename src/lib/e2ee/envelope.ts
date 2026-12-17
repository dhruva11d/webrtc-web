// The envelope that carries a call key to one device, fingerprints and the security code (server docs
// group-call/16). WebCrypto only. The server, the phone app and this file are checked against the same vectors.

export type Identity = {
  deviceId: string;
  /** The private halves cannot be exported. */
  ecdh: CryptoKeyPair;
  sign: CryptoKeyPair;
  ecdhPublic: Uint8Array;
  signPublic: Uint8Array;
};

export type Envelope = { ephemeral_public: string; ciphertext: string; signature: string };

/** An envelope opens only for the call, epoch and two devices it was made for. */
export type Route = { callId: string; epoch: number; from: string; to: string };

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;
const ECDSA = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGNING = { name: "ECDSA", hash: "SHA-256" } as const;

export const toBase64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));
export const fromBase64 = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

const utf8 = (text: string) => new TextEncoder().encode(text);
const buffer = (bytes: Uint8Array) => bytes as Uint8Array<ArrayBuffer>;
const join = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const sha256 = async (bytes: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", buffer(bytes)));
const raw = async (key: CryptoKey) => new Uint8Array(await crypto.subtle.exportKey("raw", key));

export async function newIdentity(deviceId: string): Promise<Identity> {
  const ecdh = (await crypto.subtle.generateKey(ECDH, false, ["deriveBits"])) as CryptoKeyPair;
  const sign = (await crypto.subtle.generateKey(ECDSA, false, ["sign", "verify"])) as CryptoKeyPair;
  return { deviceId, ecdh, sign, ecdhPublic: await raw(ecdh.publicKey), signPublic: await raw(sign.publicKey) };
}

const aadOf = (r: Route) => `${r.callId}|${r.epoch}|${r.from}|${r.to}`;
const signedBytes = (r: Route, ephemeral: Uint8Array, ciphertext: Uint8Array) =>
  join(utf8(`call-key-sig-v1|${aadOf(r)}|`), ephemeral, ciphertext);

async function wrapKey(route: Route, mine: CryptoKey, theirs: Uint8Array) {
  const other = await crypto.subtle.importKey("raw", buffer(theirs), ECDH, false, []);
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: other }, mine, 256);
  const material = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: utf8(`call-key-v1|${route.callId}|${route.epoch}`) },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

export async function seal(route: Route, recipient: Uint8Array, signing: CryptoKey, callKey: Uint8Array): Promise<Envelope> {
  const ephemeral = (await crypto.subtle.generateKey(ECDH, false, ["deriveBits"])) as CryptoKeyPair;
  const ephemeralPublic = await raw(ephemeral.publicKey);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await wrapKey(route, ephemeral.privateKey, recipient);
  const sealed = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: utf8(aadOf(route)) }, key, buffer(callKey));
  const ciphertext = join(iv, new Uint8Array(sealed));
  const signature = await crypto.subtle.sign(SIGNING, signing, buffer(signedBytes(route, ephemeralPublic, ciphertext)));
  return { ephemeral_public: toBase64(ephemeralPublic), ciphertext: toBase64(ciphertext), signature: toBase64(new Uint8Array(signature)) };
}

/** The call key, or null if the envelope is not the sender's or not for this route. */
export async function open(route: Route, envelope: Envelope, mine: CryptoKey, senderSign: Uint8Array): Promise<Uint8Array | null> {
  try {
    const ephemeral = fromBase64(envelope.ephemeral_public);
    const ciphertext = fromBase64(envelope.ciphertext);
    const verifier = await crypto.subtle.importKey("raw", buffer(senderSign), ECDSA, false, ["verify"]);
    const genuine = await crypto.subtle.verify(
      SIGNING,
      verifier,
      fromBase64(envelope.signature),
      buffer(signedBytes(route, ephemeral, ciphertext)),
    );
    if (!genuine) return null;
    const key = await wrapKey(route, mine, ephemeral);
    const opened = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ciphertext.subarray(0, 12), additionalData: utf8(aadOf(route)) },
      key,
      ciphertext.subarray(12),
    );
    return new Uint8Array(opened);
  } catch {
    return null;
  }
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

export async function fingerprint(ecdhPublic: Uint8Array, signPublic: Uint8Array) {
  return hex(await sha256(join(ecdhPublic, signPublic)));
}

/** Six groups of four digits, the same on every device that sees the same keys. */
export async function securityCode(callId: string, fingerprints: string[]) {
  const digest = await sha256(utf8(`security-code-v1|${callId}|${[...fingerprints].sort().join("|")}`));
  const view = new DataView(digest.buffer);
  return Array.from({ length: 6 }, (_, i) => String(view.getUint32(i * 4) % 10000).padStart(4, "0")).join(" ");
}
