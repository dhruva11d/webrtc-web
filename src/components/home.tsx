"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { errorCodeOf } from "@/lib/errors";
import { PENDING_JOIN } from "@/lib/join";
import { errorText } from "@/lib/messages";
import type { Connection, LinkStatus } from "@/lib/types";
import { useAccount, useApp, useCall, useGroup } from "./providers";
import { button, card, input } from "./ui";

const LINK: Record<LinkStatus, { text: string; dot: string }> = {
  online: { text: "Ready for calls", dot: "bg-emerald-400" },
  connecting: { text: "Connecting…", dot: "bg-amber-400" },
  offline: { text: "No connection, retrying…", dot: "bg-red-500" },
  replaced: { text: "In use somewhere else", dot: "bg-red-500" },
  signedOut: { text: "Signed out", dot: "bg-red-500" },
};

export function Home() {
  const { session, events } = useApp();
  const { user, link } = useAccount();
  const logout = useMutation({ mutationFn: () => session.logout() });

  return (
    <main className="mx-auto w-full max-w-xl space-y-4 p-4">
      <header className={`${card} flex flex-wrap items-center justify-between gap-3`}>
        <div>
          <p className="text-lg font-semibold">{user?.display_name}</p>
          <p className="flex items-center gap-2 text-sm text-slate-300" role="status">
            <span className={`h-2 w-2 rounded-full ${LINK[link].dot}`} />
            {LINK[link].text}
          </p>
        </div>
        <button type="button" className={button.quiet} onClick={() => logout.mutate()} disabled={logout.isPending}>
          Sign out
        </button>
      </header>

      {link === "replaced" && (
        <div className={`${card} space-y-3`}>
          <p>
            This account is now connected from another tab or phone, so calls ring there. To call between this
            browser and your phone, sign in with two different accounts.
          </p>
          <button type="button" className={button.primary} onClick={() => events.start()}>
            Use calls here
          </button>
        </div>
      )}

      <People />
      <JoinCall />
      <Invite />
      <NotifyButton />
    </main>
  );
}

function People() {
  const app = useApp();
  const { api, call } = app;
  const { user, link } = useAccount();
  const state = useCall();
  const queryClient = useQueryClient();
  const key = ["connections", user?.id];
  // Someone may redeem your code at any moment, and nothing tells this page.
  const people = useQuery({ queryKey: key, queryFn: api.connections, refetchInterval: 15_000 });
  const group = useGroup();
  const [picked, setPicked] = useState<string[] | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const remove = useMutation({
    mutationFn: (person: Connection) => api.removeConnection(person.id),
    onSettled: () => {
      setRemoving(null);
      return queryClient.invalidateQueries({ queryKey: key });
    },
  });

  return (
    <section className={`${card} space-y-3`}>
      <h2 className="font-semibold">People you can call</h2>
      {state.kind === "idle" && state.errorCode && (
        <p role="alert" className="text-sm text-red-400">
          {errorText(state.errorCode)}
        </p>
      )}
      {group.call.kind === "idle" && group.call.errorCode && (
        <p role="alert" className="text-sm text-red-400">
          {errorText(group.call.errorCode)}
        </p>
      )}
      {group.enabled && (people.data?.length ?? 0) >= 2 && (
        <div className="flex flex-wrap items-center gap-2">
          {picked === null ? (
            <button type="button" className={button.primary} onClick={() => setPicked([])}>
              New group call
            </button>
          ) : (
            <>
              <button
                type="button"
                className={button.success}
                disabled={link !== "online" || picked.length < 2 || picked.length > 9}
                onClick={() => {
                  void app.group.start(picked);
                  setPicked(null);
                }}
              >
                Call {picked.length} people
              </button>
              <button type="button" className={button.quiet} onClick={() => setPicked(null)}>
                Cancel
              </button>
              <span className="text-sm text-slate-400">Tick 2 to 9 people.</span>
            </>
          )}
        </div>
      )}
      {people.isPending && <p className="text-slate-400">Loading…</p>}
      {people.error && <p className="text-sm text-red-400">{errorText(errorCodeOf(people.error))}</p>}
      {people.data?.length === 0 && (
        <p className="text-slate-400">Nobody yet. Share an invite code, or enter one you were given.</p>
      )}
      <ul className="divide-y divide-slate-700">
        {people.data?.map((person) => (
          <li key={person.id} className="flex items-center justify-between gap-2 py-2">
            {picked === null ? (
              <span>{person.display_name}</span>
            ) : (
              <label className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={picked.includes(person.id)}
                  onChange={(event) =>
                    setPicked(event.target.checked ? [...picked, person.id] : picked.filter((id) => id !== person.id))
                  }
                />
                {person.display_name}
              </label>
            )}
            <span className="flex gap-2">
              {removing === person.id ? (
                <>
                  <button
                    type="button"
                    className={button.danger}
                    onClick={() => remove.mutate(person)}
                    disabled={remove.isPending}
                  >
                    Yes, remove
                  </button>
                  <button type="button" className={button.quiet} onClick={() => setRemoving(null)}>
                    Keep
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    className={button.success}
                    disabled={link !== "online"}
                    onClick={() => void call.call(person)}
                    aria-label={`Call ${person.display_name}`}
                  >
                    Call
                  </button>
                  <button
                    type="button"
                    className={button.quiet}
                    onClick={() => setRemoving(person.id)}
                    aria-label={`Remove ${person.display_name}`}
                  >
                    Remove
                  </button>
                </>
              )}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

function JoinCall() {
  const { group } = useApp();
  const { link } = useAccount();
  const enabled = useGroup().enabled;
  // Filled in when the person opened a join link; Join is still their choice.
  const [text, setText] = useState(() => sessionStorage.getItem(PENDING_JOIN) ?? "");
  if (!enabled) return null;
  return (
    <form
      className={`${card} space-y-2`}
      onSubmit={(event) => {
        event.preventDefault();
        sessionStorage.removeItem(PENDING_JOIN);
        void group.joinLink(text);
        setText("");
      }}
    >
      <h2 className="font-semibold">Join a call with a link</h2>
      <div className="flex flex-wrap gap-2">
        <input
          className={`${input} min-w-0 flex-1`}
          aria-label="Call link"
          placeholder="Paste a call link"
          value={text}
          onChange={(event) => setText(event.target.value)}
          required
        />
        <button type="submit" className={button.success} disabled={link !== "online"}>
          Join
        </button>
      </div>
    </form>
  );
}

function Invite() {
  const { api } = useApp();
  const { user } = useAccount();
  const queryClient = useQueryClient();
  const create = useMutation({ mutationFn: api.createInvite });
  const redeem = useMutation({
    mutationFn: api.redeem,
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["connections", user?.id] }),
  });
  const [code, setCode] = useState("");
  const [copied, setCopied] = useState(false);

  return (
    <section className={`${card} space-y-4`}>
      <h2 className="font-semibold">Connect with someone</h2>

      <div className="space-y-2">
        <button type="button" className={button.primary} onClick={() => create.mutate()} disabled={create.isPending}>
          Create my invite code
        </button>
        {create.data && (
          <div className="space-y-2">
            <p className="font-mono break-all" data-testid="invite-code">
              {create.data.code}
            </p>
            <button
              type="button"
              className={button.quiet}
              onClick={() => void navigator.clipboard.writeText(create.data.code).then(() => setCopied(true))}
            >
              {copied ? "Copied" : "Copy"}
            </button>
            <p className="text-sm text-slate-400">Shown only once. A new code stops the old one working.</p>
          </div>
        )}
        {create.error && <p className="text-sm text-red-400">{errorText(errorCodeOf(create.error))}</p>}
      </div>

      <form
        className="flex flex-wrap gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          redeem.mutate(code.trim(), { onSuccess: () => setCode("") });
        }}
      >
        <input
          className={`${input} min-w-0 flex-1`}
          aria-label="Invite code"
          placeholder="Enter a code you were given"
          value={code}
          onChange={(event) => setCode(event.target.value)}
          required
        />
        <button type="submit" className={button.quiet} disabled={redeem.isPending}>
          Connect
        </button>
      </form>
      {redeem.data && (
        <p className="text-sm text-emerald-400" role="status">
          {redeem.data.already_connected ? "Already connected to " : "Connected to "}
          {redeem.data.user.display_name}.
        </p>
      )}
      {redeem.error && <p className="text-sm text-red-400">{errorText(errorCodeOf(redeem.error))}</p>}
    </section>
  );
}

/** A browser has no push: calls ring only while this page is open, and this helps when it is behind others. */
function NotifyButton() {
  const [permission, setPermission] = useState(() =>
    typeof Notification === "undefined" ? "denied" : Notification.permission,
  );
  return (
    <p className="text-center text-sm text-slate-400">
      Keep this page open to receive calls.{" "}
      {permission === "default" && (
        <button
          type="button"
          className="text-indigo-300 underline"
          onClick={() => void Notification.requestPermission().then(setPermission)}
        >
          Show a notification for incoming calls
        </button>
      )}
    </p>
  );
}
