import { ApiError, NetworkError } from "./errors";

export type HttpOptions = { token?: string; body?: unknown };
export type HttpResult = { data: unknown; headers: Headers };
export type Http = (method: string, path: string, options?: HttpOptions) => Promise<HttpResult>;

/** Paths are relative: the app and the server share one address. */
export function createHttp(fetcher: typeof fetch = (...args) => fetch(...args)): Http {
  return async (method, path, { token, body } = {}) => {
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response: Response;
    let text: string;
    try {
      response = await fetcher(path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
      text = await response.text();
    } catch (cause) {
      throw new NetworkError("request failed", { cause });
    }
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      // The media server answers errors in plain text.
    }
    if (!response.ok) {
      const code = (data as { error?: string } | null)?.error;
      throw new ApiError(response.status, code ?? (response.status === 409 ? "room_full" : "internal"));
    }
    return { data, headers: response.headers };
  };
}
