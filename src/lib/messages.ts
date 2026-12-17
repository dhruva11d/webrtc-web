const ERRORS: Record<string, string> = {
  username_taken: "That username is taken.",
  weak_password: "That password is too weak. Use a longer one.",
  invalid_username: "That username is not allowed.",
  invalid_display_name: "That name is not allowed.",
  bad_credentials: "Wrong username or password.",
  rate_limited: "Too many tries. Wait a minute.",
  invalid_code: "That invite code is not valid.",
  own_code: "That is your own code. Send it to the other person.",
  not_connected: "You are not connected to this person.",
  caller_busy: "You are already in a call.",
  not_found: "That no longer exists.",
  offline: "No connection to the server. Try again.",
  call_full: "The call is full (10 people).",
  server_busy: "The server is busy. Try again later.",
  unavailable: "Group calls are not available.",
  too_many_invitees: "A call holds 10 people.",
  update_required: "Someone you chose needs to update the app first.",
  wrong_kind: "That does not work on this call.",
  bad_request: "Choose at least two people.",
  not_host: "Only the host can do that.",
  link_invalid: "This link no longer works.",
  e2ee_required: "This call is end-to-end encrypted. It needs an up-to-date app or browser.",
  key_unavailable: "Could not get the encryption key yet.",
  removed: "The host removed you from this call.",
};

export const errorText = (code: string) => ERRORS[code] ?? "Something went wrong. Try again.";

const END_REASONS: Record<string, string> = {
  busy: "They are in another call.",
  missed: "No answer.",
  declined: "Call declined.",
  cancelled: "Call cancelled.",
  completed: "Call ended.",
  failed: "Could not connect the call.",
  dropped: "The connection was lost.",
  unavailable: "They cannot be reached right now.",
  host_ended: "The host ended the call.",
  removed: "The host removed you from the call.",
};

export const endReasonText = (reason: string | null) => END_REASONS[reason ?? ""] ?? "Call ended.";
