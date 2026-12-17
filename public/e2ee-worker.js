"use strict";
// Encrypts and decrypts each media frame with the call key (server docs group-call/16 section 4.7). The phone's
// native encryptor writes the same format:
//   [clear bytes][AES-GCM ciphertext + 16-byte tag][12-byte IV][12][key index]
//   clear: VP8 key frame 10, delta frame 3, audio 1 (they are the additional data of the tag)
//   IV: ssrc | rtp timestamp | timestamp - (send count % 0xffff), big endian
//   key: PBKDF2-SHA256(call key, salt, 100000) -> AES-GCM 128, one per index in a ring of 16
// A frame is never passed on in the clear: without a key it is dropped. Keys are never logged.

const IV_LEN = 12;
const TRAILER = IV_LEN + 2;
const keys = new Map(); // index -> CryptoKey
let sendIndex = null;
const counts = new Map(); // ssrc -> frames sent
let sent = 0;
let received = {}; // "receiver id|kind" -> { ok, bad } since the last report

async function derive(material, salt) {
  const base = await crypto.subtle.importKey("raw", material, "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: new TextEncoder().encode(salt), iterations: 100000, hash: "SHA-256" },
    base,
    { name: "AES-GCM", length: 128 },
    false,
    ["encrypt", "decrypt"],
  );
}

const clearBytes = (kind, type) => (kind === "audio" ? 1 : type === "key" ? 10 : 3);

function makeIv(ssrc, ts) {
  if (!counts.has(ssrc)) counts.set(ssrc, Math.floor(Math.random() * 0xffff));
  const n = counts.get(ssrc);
  counts.set(ssrc, n + 1);
  const iv = new DataView(new ArrayBuffer(IV_LEN));
  iv.setUint32(0, ssrc >>> 0);
  iv.setUint32(4, ts >>> 0);
  iv.setUint32(8, (ts - (n % 0xffff)) >>> 0);
  return new Uint8Array(iv.buffer);
}

async function sealFrame(key, index, iv, data, clear) {
  const head = Math.min(clear, data.length);
  const sealed = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: data.subarray(0, head) }, key, data.subarray(head)),
  );
  const out = new Uint8Array(head + sealed.length + TRAILER);
  out.set(data.subarray(0, head), 0);
  out.set(sealed, head);
  out.set(iv, head + sealed.length);
  out[out.length - 2] = IV_LEN;
  out[out.length - 1] = index;
  return out;
}

/** The plain frame, or null if it cannot be opened: no key for its index, damaged, or not encrypted at all. */
async function openFrame(ring, data, clear) {
  if (data.length < TRAILER + 1 || data[data.length - 2] !== IV_LEN) return null;
  const key = ring.get(data[data.length - 1]);
  if (!key) return null;
  const head = Math.min(clear, data.length - TRAILER);
  const iv = data.subarray(data.length - TRAILER, data.length - 2);
  try {
    const plain = new Uint8Array(
      await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: data.subarray(0, head) }, key, data.subarray(head, data.length - TRAILER)),
    );
    const out = new Uint8Array(head + plain.length);
    out.set(data.subarray(0, head), 0);
    out.set(plain, head);
    return out;
  } catch {
    return null;
  }
}

async function encode(frame, kind) {
  const data = new Uint8Array(frame.data);
  // Silence suppression can make an empty frame; there is nothing in it to hide.
  if (data.length === 0) return frame;
  const key = sendIndex === null ? undefined : keys.get(sendIndex);
  if (!key) return null;
  const ssrc = frame.getMetadata?.().synchronizationSource ?? 0;
  const out = await sealFrame(key, sendIndex, makeIv(ssrc, frame.timestamp ?? 0), data, clearBytes(kind, frame.type));
  frame.data = out.buffer;
  sent++;
  return frame;
}

async function decode(frame, kind, id) {
  const data = new Uint8Array(frame.data);
  if (data.length === 0) return frame;
  // Voice and video apart, so that one working cannot hide the other failing.
  const count = (received[`${id}|${kind}`] ??= { ok: 0, bad: 0 });
  const out = await openFrame(keys, data, clearBytes(kind, frame.type));
  if (!out) {
    count.bad++;
    return null;
  }
  count.ok++;
  frame.data = out.buffer;
  return frame;
}

function pipe(readable, writable, { operation, kind, id }) {
  readable
    .pipeThrough(
      new TransformStream({
        async transform(frame, controller) {
          const out = operation === "encode" ? await encode(frame, kind) : await decode(frame, kind, id);
          if (out) controller.enqueue(out);
        },
      }),
    )
    .pipeTo(writable)
    // The connection closing ends the stream; there is nothing to do about it.
    .catch(() => {});
}

async function handle(m) {
  if (m.type === "key") keys.set(m.index, await derive(m.material, m.salt));
  else if (m.type === "use") sendIndex = m.index;
  else if (m.type === "drop" && m.index !== sendIndex) keys.delete(m.index);
  else if (m.type === "reset") {
    keys.clear();
    counts.clear();
    sendIndex = null;
    sent = 0;
    received = {};
  }
}

// In order: "use" must not overtake the key it names, which takes a while to derive.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
  if (data.type === "streams") pipe(data.readable, data.writable, data.options);
  else queue = queue.then(() => handle(data)).catch(() => {});
};
self.onrtctransform = ({ transformer }) => pipe(transformer.readable, transformer.writable, transformer.options);

if (typeof self.postMessage === "function") {
  setInterval(() => {
    if (!sent && !Object.keys(received).length) return;
    self.postMessage({ type: "frames", sent, in: received });
    sent = 0;
    received = {};
  }, 500);
}

// For the tests, which run this file outside a worker.
self.frameCrypto = { derive, clearBytes, sealFrame, openFrame };
