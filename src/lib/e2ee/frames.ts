/** The same constant as the phone app. It is not a secret (testdata/e2ee_vectors.json, app_salt). */
export const FRAME_SALT = "call-app-e2ee-v1";

export type FrameReport = { sent: number; in: Record<string, { ok: number; bad: number }> };

/** What the key manager needs of the frame encryption. */
export interface FrameKeys {
  install(index: number, material: Uint8Array): void;
  /** Frames are sent with this key from now on. */
  use(index: number): void;
  drop(index: number): void;
  reset(): void;
  onReport(listener: (report: FrameReport) => void): void;
}

/** What a media engine needs of it. */
export interface FrameTransforms {
  /** Extra settings a connection needs so that its frames can be changed. */
  config(): RTCConfiguration;
  attach(side: RTCRtpSender | RTCRtpReceiver, operation: "encode" | "decode", kind: "audio" | "video", id: string): void;
}

type ScriptTransform = new (worker: Worker, options: unknown) => unknown;
/** Chrome before RTCRtpScriptTransform. */
type Legacy = { createEncodedStreams?: () => { readable: ReadableStream; writable: WritableStream } };

const scriptTransform = () => (globalThis as { RTCRtpScriptTransform?: ScriptTransform }).RTCRtpScriptTransform;

export function canEncryptFrames(): boolean {
  if (typeof RTCRtpSender === "undefined" || typeof indexedDB === "undefined" || !globalThis.crypto?.subtle) return false;
  return Boolean(scriptTransform()) || "createEncodedStreams" in RTCRtpSender.prototype;
}

export class WorkerFrames implements FrameKeys, FrameTransforms {
  private started: Worker | null = null;
  private listeners: ((report: FrameReport) => void)[] = [];

  private get worker() {
    if (!this.started) {
      this.started = new Worker("/e2ee-worker.js");
      this.started.onmessage = ({ data }) => {
        if (data?.type === "frames") this.listeners.forEach((listener) => listener(data as FrameReport));
      };
    }
    return this.started;
  }

  onReport(listener: (report: FrameReport) => void) {
    this.listeners.push(listener);
  }

  install(index: number, material: Uint8Array) {
    this.worker.postMessage({ type: "key", index, material, salt: FRAME_SALT });
  }

  use(index: number) {
    this.worker.postMessage({ type: "use", index });
  }

  drop(index: number) {
    this.worker.postMessage({ type: "drop", index });
  }

  reset() {
    this.started?.postMessage({ type: "reset" });
  }

  config(): RTCConfiguration {
    return (scriptTransform() ? {} : { encodedInsertableStreams: true }) as RTCConfiguration;
  }

  attach(side: RTCRtpSender | RTCRtpReceiver, operation: "encode" | "decode", kind: "audio" | "video", id: string) {
    const options = { operation, kind, id };
    const Transform = scriptTransform();
    if (Transform) {
      (side as unknown as { transform: unknown }).transform = new Transform(this.worker, options);
      return;
    }
    const { readable, writable } = (side as unknown as Legacy).createEncodedStreams!();
    this.worker.postMessage({ type: "streams", readable, writable, options }, [readable, writable]);
  }
}
