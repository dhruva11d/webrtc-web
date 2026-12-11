/** The server answered and said no. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(code);
  }
}

/** No answer could be had. */
export class NetworkError extends Error {}

export class SignedOutError extends Error {}

/** The server refused a WebSocket request. */
export class EventError extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export class NotOnlineError extends Error {}

export function errorCodeOf(error: unknown): string {
  if (error instanceof ApiError || error instanceof EventError) return error.code;
  if (error instanceof NetworkError || error instanceof NotOnlineError) return "offline";
  return "unknown";
}
