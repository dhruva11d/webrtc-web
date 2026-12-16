/** Where an opened join link waits until the person is signed in and presses Join. */
export const PENDING_JOIN = "call-app.join";

/** The call and the secret of a pasted link or code, or null if it is neither. */
export function parseLink(text: string): { callId: string; token: string } | null {
  const code = text.slice(text.indexOf("#") + 1).trim();
  const dot = code.indexOf(".");
  return dot > 0 && dot < code.length - 1 ? { callId: code.slice(0, dot), token: code.slice(dot + 1) } : null;
}
