import { askForAudioResends } from "./audio-sdp";
import type { FrameTransforms } from "./e2ee/frames";
import { createStatsReader, type StatRow } from "./stats";

/** The camera or microphone could not be opened. Trying again by itself would not help. */
export class MediaPermissionError extends Error {}

/** The WebRTC work of one join. Tests use a fake. */
export interface MediaEngine {
  onFailed: (() => void) | null;
  onRemoteMedia: ((stream: MediaStream) => void) | null;
  openLocalMedia(muted: boolean, cameraOff: boolean): Promise<{ stream: MediaStream; hasCamera: boolean }>;
  /** Offers are returned only after ICE gathering: the server takes one message, not a trickle. */
  createPublishOffer(): Promise<string>;
  setPublishAnswer(sdp: string): Promise<void>;
  createSubscribeOffer(): Promise<string>;
  setSubscribeAnswer(sdp: string): Promise<void>;
  setMuted(muted: boolean): void;
  setCameraEnabled(enabled: boolean): void;
  switchCamera(): Promise<MediaStream | null>;
  stats(): Promise<string[]>;
  close(): void;
}

// Asked for outright: the browser then cancels echo and noise from the microphone, and levels the volume.
const VOICE: MediaTrackConstraints = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };

const CAMERA: MediaTrackConstraints = {
  facingMode: "user",
  width: { ideal: 1280 },
  height: { ideal: 720 },
  frameRate: { ideal: 30 },
};

export class BrowserMediaEngine implements MediaEngine {
  onFailed: (() => void) | null = null;
  onRemoteMedia: ((stream: MediaStream) => void) | null = null;
  private local: MediaStream | null = null;
  private publisher: RTCPeerConnection | null = null;
  protected subscriber: RTCPeerConnection | null = null;
  protected videoSender: RTCRtpSender | null = null;
  private stopPlaceholder: (() => void) | null = null;
  private readStats = createStatsReader();
  private cameraEnabled = true;
  protected closed = false;

  /** `frames` is given for an encrypted call: every frame then goes through it, in both directions. */
  constructor(protected frames: FrameTransforms | null = null) {}

  async openLocalMedia(muted: boolean, cameraOff: boolean) {
    // Absent on a page that is not HTTPS or localhost.
    if (!navigator.mediaDevices) throw new MediaPermissionError();
    let stream: MediaStream;
    let hasCamera = true;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: VOICE, video: CAMERA });
    } catch {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: VOICE });
      } catch {
        throw new MediaPermissionError();
      }
      // The server counts a person as sending only once video arrives, so send a still picture.
      const placeholder = placeholderVideo();
      this.stopPlaceholder = placeholder.stop;
      stream.addTrack(placeholder.track);
      hasCamera = false;
    }
    if (this.closed) {
      stream.getTracks().forEach((t) => t.stop());
      this.stopPlaceholder?.();
      throw new Error("closed while opening the camera");
    }
    this.local = stream;
    this.setMuted(muted);
    this.setCameraEnabled(!cameraOff);
    return { stream, hasCamera };
  }

  async createPublishOffer() {
    const pc = (this.publisher = this.connection());
    const stream = this.local!;
    const audio = pc.addTransceiver(stream.getAudioTracks()[0], { direction: "sendonly", streams: [stream] });
    // Encrypted voice goes without redundancy: the server cannot take it out again for who cannot read it.
    if (this.frames) plainAudio(audio, RTCRtpSender);
    else preferRedundantAudio(audio);
    this.frames?.attach(audio.sender, "encode", "audio", "");
    const video = pc.addTransceiver(stream.getVideoTracks()[0], {
      direction: "sendonly",
      streams: [stream],
      // Three sizes of the same picture, lowest first; the server forwards the one a viewer can take.
      sendEncodings: [
        { rid: "q", scaleResolutionDownBy: 4, maxBitrate: 150_000 },
        { rid: "h", scaleResolutionDownBy: 2, maxBitrate: 500_000 },
        { rid: "f", scaleResolutionDownBy: 1, maxBitrate: 1_500_000 },
      ],
    });
    this.videoSender = video.sender;
    preferVp8(video, RTCRtpSender, this.frames !== null);
    this.frames?.attach(video.sender, "encode", "video", "");
    await preferSmoothMotion(video.sender);
    return offer(pc);
  }

  async setPublishAnswer(sdp: string) {
    await this.publisher!.setRemoteDescription({ type: "answer", sdp });
  }

  async createSubscribeOffer() {
    const pc = (this.subscriber = this.connection());
    const remote: MediaStreamTrack[] = [];
    pc.ontrack = (event) => {
      if (this.closed) return;
      remote.push(event.track);
      this.onRemoteMedia?.(new MediaStream(remote));
    };
    const video = pc.addTransceiver("video", { direction: "recvonly" });
    const audio = pc.addTransceiver("audio", { direction: "recvonly" });
    this.decrypting(video, "video", "peer");
    this.decrypting(audio, "audio", "peer");
    return offer(pc);
  }

  async setSubscribeAnswer(sdp: string) {
    await this.subscriber!.setRemoteDescription({ type: "answer", sdp });
  }

  setMuted(muted: boolean) {
    this.local?.getAudioTracks().forEach((t) => (t.enabled = !muted));
  }

  setCameraEnabled(enabled: boolean) {
    this.cameraEnabled = enabled;
    this.local?.getVideoTracks().forEach((t) => (t.enabled = enabled));
  }

  /** Moves to the next camera. Returns the new preview, or null if there is only one. */
  async switchCamera() {
    const current = this.local?.getVideoTracks()[0];
    if (!current || !this.videoSender || this.stopPlaceholder) return null;
    const cameras = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "videoinput");
    if (cameras.length < 2) return null;
    const index = cameras.findIndex((d) => d.deviceId === current.getSettings().deviceId);
    const next = cameras[(index + 1) % cameras.length];
    // Some phones cannot open a second camera while the first is running.
    current.stop();
    const opened = await navigator.mediaDevices.getUserMedia({
      video: { ...CAMERA, facingMode: undefined, deviceId: { exact: next.deviceId } },
    });
    const track = opened.getVideoTracks()[0];
    if (this.closed) {
      track.stop();
      return null;
    }
    track.enabled = this.cameraEnabled;
    await this.videoSender.replaceTrack(track);
    this.local!.removeTrack(current);
    this.local!.addTrack(track);
    return new MediaStream(this.local!.getTracks());
  }

  async stats() {
    if (this.closed) return [];
    const rows = async (pc: RTCPeerConnection | null) => {
      const list: StatRow[] = [];
      (await pc?.getStats())?.forEach((row) => list.push(row as StatRow));
      return list;
    };
    return this.readStats(await rows(this.publisher), await rows(this.subscriber));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    // Stopping the tracks is what turns the camera light off.
    this.local?.getTracks().forEach((t) => t.stop());
    this.stopPlaceholder?.();
    this.publisher?.close();
    this.subscriber?.close();
  }

  /** Attached before the offer, so that no frame is played without being opened. */
  protected decrypting(line: RTCRtpTransceiver, kind: "audio" | "video", id: string) {
    if (!this.frames) return;
    if (kind === "audio") plainAudio(line, RTCRtpReceiver);
    else preferVp8(line, RTCRtpReceiver, true);
    this.frames.attach(line.receiver, "decode", kind, id);
  }

  protected connection() {
    const pc = new RTCPeerConnection(this.frames?.config());
    pc.onconnectionstatechange = () => {
      if (!this.closed && pc.connectionState === "failed") this.onFailed?.();
    };
    return pc;
  }
}

/** Each voice packet then carries the one before it too, so one lost packet is not heard. */
function preferRedundantAudio(transceiver: RTCRtpTransceiver) {
  const codecs = RTCRtpSender.getCapabilities?.("audio")?.codecs ?? [];
  const isRed = (c: { mimeType: string }) => c.mimeType.toLowerCase() === "audio/red";
  if (!codecs.some(isRed) || !transceiver.setCodecPreferences) return;
  transceiver.setCodecPreferences([...codecs.filter(isRed), ...codecs.filter((c) => !isRed(c))]);
}

/** No redundant copies: with them the server could not read what it forwards (encrypted calls only). */
function plainAudio(transceiver: RTCRtpTransceiver, side: typeof RTCRtpSender | typeof RTCRtpReceiver) {
  const codecs = side.getCapabilities?.("audio")?.codecs ?? [];
  if (!codecs.length || !transceiver.setCodecPreferences) return;
  transceiver.setCodecPreferences(codecs.filter((c) => c.mimeType.toLowerCase() !== "audio/red"));
}

/**
 * The server forwards VP8 and H.264; the software VP8 encoder is the one that can always do simulcast. Encrypted calls
 * are VP8 only: the clear bytes left for the server are VP8's.
 */
function preferVp8(transceiver: RTCRtpTransceiver, side: typeof RTCRtpSender | typeof RTCRtpReceiver, encrypted: boolean) {
  const codecs = side.getCapabilities?.("video")?.codecs ?? [];
  const named = (...names: string[]) => codecs.filter((c) => names.includes(c.mimeType.toLowerCase()));
  const vp8 = named("video/vp8");
  if (!vp8.length || !transceiver.setCodecPreferences) return;
  transceiver.setCodecPreferences([...vp8, ...(encrypted ? named("video/rtx") : named("video/rtx", "video/red", "video/ulpfec"))]);
}

/** On a busy device or a weak link a softer picture is better than a jerky one. */
async function preferSmoothMotion(sender: RTCRtpSender) {
  try {
    const parameters = sender.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
    parameters.degradationPreference = "maintain-framerate";
    await sender.setParameters(parameters);
  } catch {
    // The call works without it.
  }
}

export async function offer(pc: RTCPeerConnection) {
  const { sdp } = await pc.createOffer();
  await pc.setLocalDescription({ type: "offer", sdp: askForAudioResends(sdp!) });
  await new Promise<void>((resolve) => {
    if (pc.iceGatheringState === "complete") return resolve();
    // Whatever has been found after 3 s is used: one slow network interface must not stall the call.
    const timer = setTimeout(resolve, 3000);
    pc.onicegatheringstatechange = () => {
      if (pc.iceGatheringState !== "complete") return;
      clearTimeout(timer);
      resolve();
    };
  });
  return pc.localDescription!.sdp;
}

function placeholderVideo() {
  const canvas = document.createElement("canvas");
  canvas.width = 640;
  canvas.height = 360;
  const context = canvas.getContext("2d")!;
  const draw = () => {
    context.fillStyle = "#1f2937";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = "#e5e7eb";
    context.font = "32px sans-serif";
    context.textAlign = "center";
    context.fillText("No camera", canvas.width / 2, canvas.height / 2);
  };
  draw();
  // A canvas sends a frame only when it is drawn on.
  const timer = setInterval(draw, 200);
  const track = canvas.captureStream(5).getVideoTracks()[0];
  return {
    track,
    stop: () => {
      clearInterval(timer);
      track.stop();
    },
  };
}
