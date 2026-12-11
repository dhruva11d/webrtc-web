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

export type ServerMessage = {
  type: string;
  reply_to?: string;
  code?: string;
  call_id?: string;
  state?: CallPhase;
  end_reason?: string;
  from?: Connection;
  open_call?: CallView | null;
  media?: MediaTicket;
  muted?: boolean;
  camera_off?: boolean;
};

export type LinkStatus =
  | "offline"
  | "connecting"
  | "online"
  /** The same account connected somewhere else: this tab stops, it does not fight for the line. */
  | "replaced"
  /** The login is dead: go to sign-in. */
  | "signedOut";
