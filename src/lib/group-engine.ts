import { BrowserMediaEngine, type MediaEngine, offer } from "./media-engine";
import { connectionPath, type StatRow } from "./stats";

export const SLOTS = 10;

/** The media of one group call: the same upload as a 1:1 call, and one download with a line per seat. */
export interface GroupEngine
  extends Pick<
    MediaEngine,
    | "onFailed"
    | "openLocalMedia"
    | "createPublishOffer"
    | "setPublishAnswer"
    | "setMuted"
    | "setCameraEnabled"
    | "switchCamera"
    | "stats"
    | "close"
  > {
  onTrack: ((seat: number, track: MediaStreamTrack) => void) | null;
  createDownlinkOffer(): Promise<string>;
  setDownlinkAnswer(sdp: string): Promise<void>;
  /** Sends only the sizes the server asked for (`media.layers`). */
  setLayers(need: string[]): Promise<void>;
  /** Whether what is received comes over TCP, the slower way round a network that blocks UDP. */
  usesTcp(): Promise<boolean>;
}

export class BrowserGroupEngine extends BrowserMediaEngine implements GroupEngine {
  onTrack: ((seat: number, track: MediaStreamTrack) => void) | null = null;

  async createDownlinkOffer() {
    const pc = (this.subscriber = this.connection());
    // Ten voices, then ten pictures: the server fills the lines in this order and never renegotiates.
    const lines = (["audio", "video"] as const).flatMap((kind) =>
      Array.from({ length: SLOTS }, () => pc.addTransceiver(kind, { direction: "recvonly" })),
    );
    lines.forEach((line, i) => this.decrypting(line, i < SLOTS ? "audio" : "video", `seat:${i % SLOTS}`));
    pc.ontrack = (event) => {
      const line = lines.indexOf(event.transceiver);
      if (!this.closed && line >= 0) this.onTrack?.(line % SLOTS, event.track);
    };
    return offer(pc);
  }

  async setDownlinkAnswer(sdp: string) {
    await this.subscriber!.setRemoteDescription({ type: "answer", sdp });
  }

  async usesTcp() {
    const rows: StatRow[] = [];
    (await this.subscriber?.getStats())?.forEach((row) => rows.push(row as StatRow));
    return connectionPath(rows) === "tcp";
  }

  async setLayers(need: string[]) {
    const sender = this.videoSender;
    if (!sender) return;
    const parameters = sender.getParameters();
    // A still picture for a missing camera has one size only.
    if (parameters.encodings.length < 2) return;
    for (const encoding of parameters.encodings) encoding.active = need.includes(encoding.rid ?? "");
    await sender.setParameters(parameters);
  }
}
