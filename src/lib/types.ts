// The server's shapes (webrtc-call-app/docs/PROTOCOL.md). Names stay as they are on the wire.

export type User = { id: string; username: string; display_name: string };

/** Holds two secrets: never log it. */
export type Session = {
  access_token: string;
  access_expires_at: string;
  refresh_token: string;
  user: User;
};

export type Connection = { id: string; display_name: string };

export type CallPhase = "ringing" | "connecting" | "active" | "reconnecting" | "ended";

export type CallView = {
  id: string;
  state: CallPhase;
  end_reason?: string | null;
  role: "caller" | "callee";
  peer: Connection;
};

export type MediaTicket = {
  sfu_url: string;
  /** A secret: sent in the Authorization header, never in a URL or a log. */
  token: string;
  room: string;
  publish_as: string;
  watch: string[];
};

export type Participant = {
  user_id: string;
  name: string;
  seat: number | null;
  status: "invited" | "joined";
  muted: boolean;
  camera_off: boolean;
  joined_at?: string;
  media: "idle" | "connecting" | "connected" | "lost";
  /** Only in an encrypted call. */
  device_id?: string;
};

/** `call.participants`, also `hello.ok.open_call` of a group call: the whole truth, newest version wins. */
export type GroupSnapshot = {
  call_id: string;
  kind: "group";
  state: CallPhase;
  version: number;
  host_id: string;
  max: number;
  participants: Participant[];
  e2ee?: boolean;
};

export type GroupTicket = {
  sfu_url: string;
  /** A secret, like MediaTicket.token. */
  token: string;
  room: string;
  publish_as: string;
  seat: number;
  slots: number;
};

export type ServerMessage = {
  type: string;
  reply_to?: string;
  code?: string;
  call_id?: string;
  state?: CallPhase;
  end_reason?: string;
  from?: Connection;
  open_call?: CallView | null;
  media?: MediaTicket | GroupTicket;
  muted?: boolean;
  camera_off?: boolean;
  kind?: "group";
  /** `hello.ok`: what the server offers. */
  server_caps?: string[];
  /** Group messages. */
  others_count?: number;
  version?: number;
  host_id?: string;
  max?: number;
  participants?: Participant[];
  seq?: number;
  dominant?: string | null;
  active?: string[];
  need?: string[];
  busy?: string[];
  /** End-to-end encryption. `envelope` is sealed for this device; never log it. */
  e2ee?: boolean;
  leader_id?: string;
  peer_device_id?: string;
  user_id?: string;
  device_id?: string;
  epoch?: number;
  from_device?: string;
  from_user_id?: string;
  envelope?: unknown;
  /** `call.link`: "CALLID.TOKEN" is a key to the call. */
  enabled?: boolean;
  link?: string;
  url?: string;
};

export type LinkStatus =
  | "offline"
  | "connecting"
  | "online"
  /** The same account connected somewhere else: this tab stops, it does not fight for the line. */
  | "replaced"
  /** The login is dead: go to sign-in. */
  | "signedOut";
