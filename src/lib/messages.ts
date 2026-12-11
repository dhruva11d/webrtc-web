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
};

export const endReasonText = (reason: string | null) => END_REASONS[reason ?? ""] ?? "Call ended.";
