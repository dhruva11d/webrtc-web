import type { Http } from "./http";
import type { SessionManager } from "./session";
import type { CallView, Connection } from "./types";

export type RedeemResult = { user: Connection; already_connected: boolean };

export function createApi(http: Http, session: SessionManager) {
  const send = <T>(method: string, path: string, body?: unknown) =>
    session.authed(async (token) => (await http(method, path, { token, body })).data as T);

  return {
    createInvite: () => send<{ code: string }>("POST", "/v1/invite"),
    redeem: (code: string) => send<RedeemResult>("POST", "/v1/invite/redeem", { code }),
    connections: () => send<Connection[]>("GET", "/v1/connections"),
    removeConnection: (userId: string) => send<null>("DELETE", `/v1/connections/${encodeURIComponent(userId)}`),
    getCall: (callId: string) => send<CallView>("GET", `/v1/calls/${encodeURIComponent(callId)}`),
  };
}

export type Api = ReturnType<typeof createApi>;
