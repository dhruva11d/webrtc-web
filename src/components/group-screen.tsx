"use client";

import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { endReasonText, errorText } from "@/lib/messages";
import { ring } from "@/lib/ringtone";
import type { Participant } from "@/lib/types";
import { AddPeople } from "./add-people";
import { LockBadge } from "./lock";
import { useAccount, useApp, useGroup, useLock } from "./providers";
import { button, card } from "./ui";

const overlay = "fixed inset-0 z-20 flex flex-col bg-slate-950";
const centered = `${overlay} items-center justify-center gap-6 p-6 text-center`;

export function GroupScreen() {
  const { group } = useApp();
  const state = useGroup();
  const ringing = state.call.kind === "incoming";
  useEffect(() => (ringing ? ring() : undefined), [ringing]);

  const call = state.call;
  if (call.kind === "idle") return null;
  if (call.kind === "over") {
    return (
      <div className={centered}>
        <p role="status">{endReasonText(call.reason)}</p>
        <button type="button" className={button.quiet} onClick={() => group.dismiss()}>
          Close
        </button>
      </div>
    );
  }
  if (call.kind === "incoming") {
    return (
      <div className={centered}>
        <h2 className="text-2xl">{call.from.display_name}</h2>
        <p role="status">
          is calling you — group call{call.others > 1 ? ` with ${call.others - 1} others` : ""}
        </p>
        <div className="flex gap-4">
          <button type="button" className={button.success} onClick={() => void group.accept()}>
            Accept
          </button>
          <button type="button" className={button.danger} onClick={() => group.decline()}>
            Decline
          </button>
        </div>
      </div>
    );
  }
  return <Talking />;
}

function Talking() {
  const { group, api, keys } = useApp();
  const { user } = useAccount();
  const state = useGroup();
  const lock = useLock();
  const contacts = useQuery({ queryKey: ["connections", user?.id], queryFn: api.connections }).data;
  const [adding, setAdding] = useState(false);
  if (state.call.kind !== "in") return null;
  const { snapshot, errorCode, notice, callId } = state.call;
  const { view, showAll, muted, cameraOff, hasCamera, local, status, dominant, active, pinned, invite, limited } = state;
  const host = snapshot?.host_id === user?.id;

  const everyone = snapshot?.participants ?? [];
  const byId = new Map(everyone.map((p) => [p.user_id, p]));
  const others = everyone.filter((p) => p.status === "joined" && p.user_id !== user?.id);
  const ringingNames = everyone.filter((p) => p.status === "invited").map((p) => p.name);
  const shown = showAll ? others.map((p) => p.user_id) : (view?.visible ?? []);
  const hidden = showAll ? [] : (view?.overflow ?? []);
  const cells = shown.length + (hidden.length ? 1 : 0);

  const notices = [
    status === "joining" && "Connecting…",
    status === "retrying" && "Video failed, trying again…",
    limited && "Limited network: pictures are smaller.",
    status === "denied" && "Allow the camera and microphone for this page, then try again.",
    !hasCamera && "No camera found: they can hear you but not see you.",
    ringingNames.length > 0 && `Ringing: ${ringingNames.join(", ")}`,
    notice,
    errorCode && errorText(errorCode),
  ].filter((n): n is string => Boolean(n));

  const tile = (id: string) => {
    const person = byId.get(id);
    if (!person || person.seat === null) return null;
    return (
      <Tile
        key={id}
        person={person}
        track={state.video[person.seat]}
        speaking={active.includes(id) || dominant === id}
        pinned={pinned === id}
        isHost={snapshot?.host_id === id}
        // In an encrypted call: somebody who is not a contact (they came by a link) cannot be vouched for.
        unverified={lock.state !== "none" && contacts !== undefined && !contacts.some((c) => c.id === id)}
        cannotDecrypt={lock.cannot.includes(id)}
        onPin={() => group.togglePin(id)}
        onRemove={host ? () => void group.remove(id) : undefined}
      />
    );
  };

  return (
    <div className={overlay}>
      <div className="flex items-center justify-between gap-2 p-2">
        <h2 className="font-semibold">Group call · {others.length + 1} people</h2>
        {(hidden.length > 0 || showAll) && (
          <button type="button" className={button.quiet} onClick={() => group.setShowAll(!showAll)}>
            {showAll ? "Back" : "All people"}
          </button>
        )}
      </div>
      <div className="relative min-h-0 flex-1 p-2">
        <div
          className={`grid h-full auto-rows-fr gap-2 ${cells <= 1 ? "grid-cols-1" : "grid-cols-1 landscape:grid-cols-2 sm:grid-cols-2"} ${showAll ? "overflow-auto" : ""}`}
        >
          {shown.map(tile)}
          {hidden.length > 0 && (
            <button
              type="button"
              className={`rounded-lg bg-slate-800 text-center ${view?.speakerHidden ? "ring-2 ring-emerald-400" : ""}`}
              onClick={() => group.setShowAll(true)}
            >
              <span className="block text-3xl font-semibold">+{hidden.length}</span>
              {view?.speakerHidden && <span className="text-sm">{byId.get(view.speakerHidden)?.name} is speaking</span>}
            </button>
          )}
        </div>
        {others.length === 0 && <p className="absolute inset-0 m-auto h-fit text-center text-slate-400">Waiting for the others…</p>}
        <div className="pointer-events-none absolute top-3 left-3 space-y-1">
          <LockBadge lock={lock} nameOf={(id) => byId.get(id)?.name ?? "someone"} onAccept={() => keys?.accept()} />
          {notices.map((n) => (
            <p key={n} role="status" className="w-fit rounded bg-black/60 px-2 py-1 text-sm">
              {n}
            </p>
          ))}
        </div>
        <SelfView stream={local} />
      </div>
      {others.map((p) => {
        const track = p.seat === null ? null : state.audio[p.seat];
        return track && <Voice key={p.user_id} track={track} />;
      })}
      <div className="flex flex-wrap justify-center gap-2 p-3">
        {status === "denied" && (
          <button type="button" className={button.primary} onClick={() => group.retryMedia()}>
            Try again
          </button>
        )}
        <button type="button" className={button.quiet} aria-pressed={muted} onClick={() => group.toggleMute()}>
          {muted ? "Unmute" : "Mute"}
        </button>
        <button type="button" className={button.quiet} aria-pressed={cameraOff} onClick={() => group.toggleCamera()} disabled={!hasCamera}>
          {cameraOff ? "Camera on" : "Camera off"}
        </button>
        <button type="button" className={button.quiet} onClick={() => void group.switchCamera()} disabled={!hasCamera}>
          Flip
        </button>
        <button type="button" className={button.quiet} onClick={() => setAdding(true)}>
          Add person
        </button>
        {host && (
          <button type="button" className={button.quiet} onClick={() => void group.setLink("on")}>
            Invite link
          </button>
        )}
        <button type="button" className={button.danger} onClick={() => group.leave()}>
          Leave
        </button>
        {host && <EndForAll onEnd={() => void group.endForAll()} />}
      </div>
      {invite && <InviteLink url={invite.url ?? `${location.origin}/join#${invite.link}`} />}
      {adding && (
        <AddPeople
          already={everyone.map((p) => p.user_id)}
          onClose={() => setAdding(false)}
          onAdd={(ids) => void group.invite(callId, ids)}
        />
      )}
    </div>
  );
}

function Tile({
  person,
  track,
  speaking,
  pinned,
  isHost,
  unverified,
  cannotDecrypt,
  onPin,
  onRemove,
}: {
  person: Participant;
  track: MediaStreamTrack | null;
  speaking: boolean;
  pinned: boolean;
  isHost: boolean;
  unverified: boolean;
  cannotDecrypt: boolean;
  onPin: () => void;
  /** Only for the host. */
  onRemove?: () => void;
}) {
  const [removing, setRemoving] = useState(false);
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = track ? new MediaStream([track]) : null;
  }, [track]);
  const reconnecting = person.media === "lost";
  const label = [person.name, speaking && "speaking", person.muted && "muted", person.camera_off && "camera off", isHost && "host", unverified && "not verified", cannotDecrypt && "cannot be decrypted"]
    .filter(Boolean)
    .join(", ");
  return (
    <div className="relative grid">
      {onRemove && (
        <button
          type="button"
          className={`${removing ? button.danger : button.quiet} absolute top-2 right-2 z-10 text-sm`}
          onClick={() => (removing ? onRemove() : setRemoving(true))}
          onBlur={() => setRemoving(false)}
          aria-label={removing ? `Yes, remove ${person.name} from the call` : `Remove ${person.name} from the call`}
        >
          {removing ? "Yes, remove" : "Remove"}
        </button>
      )}
    <button
      type="button"
      className={`relative min-h-32 overflow-hidden rounded-lg bg-slate-800 ${speaking ? "ring-4 ring-emerald-400" : ""}`}
      aria-label={label}
      aria-pressed={pinned}
      onClick={onPin}
    >
      <video ref={ref} autoPlay muted playsInline className={`absolute inset-0 h-full w-full object-cover ${person.camera_off ? "invisible" : ""}`} />
      {person.camera_off && (
        <span className="absolute inset-0 m-auto flex h-20 w-20 items-center justify-center rounded-full bg-slate-600 text-2xl">
          {person.name.slice(0, 2).toUpperCase()}
        </span>
      )}
      {cannotDecrypt && <span className="absolute inset-0 flex items-center justify-center bg-black/80">Can&apos;t decrypt</span>}
      {reconnecting && <span className="absolute inset-0 flex items-center justify-center bg-black/60">Reconnecting…</span>}
      <span className="absolute bottom-2 left-2 max-w-full truncate rounded bg-black/60 px-2 py-1 text-sm">
        {person.name}
        {person.muted ? " · muted" : ""}
        {pinned ? " · pinned" : ""}
        {isHost ? " · host" : ""}
        {unverified ? " · not verified" : ""}
      </span>
    </button>
    </div>
  );
}

function EndForAll({ onEnd }: { onEnd: () => void }) {
  const [sure, setSure] = useState(false);
  return (
    <button type="button" className={button.danger} onClick={() => (sure ? onEnd() : setSure(true))} onBlur={() => setSure(false)}>
      {sure ? "Yes, end for all" : "End for all"}
    </button>
  );
}

function InviteLink({ url }: { url: string }) {
  const { group } = useApp();
  const [copied, setCopied] = useState(false);
  return (
    <div className="fixed inset-0 z-30 flex items-center justify-center bg-black/70 p-4" role="dialog" aria-label="Invite link">
      <div className={`${card} w-full max-w-sm space-y-3`}>
        <h2 className="font-semibold">Invite link</h2>
        <p className="font-mono text-sm break-all" data-testid="invite-link">
          {url}
        </p>
        <p className="text-sm text-slate-400">Anyone signed in who has it can join. Share it with care.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={button.primary} onClick={() => void navigator.clipboard.writeText(url).then(() => setCopied(true))}>
            {copied ? "Copied" : "Copy"}
          </button>
          <button type="button" className={button.quiet} onClick={() => void group.setLink("reset").then(() => setCopied(false))}>
            New link
          </button>
          <button type="button" className={button.danger} onClick={() => void group.setLink("off")}>
            Turn off
          </button>
          <button type="button" className={button.quiet} onClick={() => group.closeInvite()}>
            Close
          </button>
        </div>
      </div>
    </div>
  );
}

/** One element per seat: an element plays only one voice reliably. */
function Voice({ track }: { track: MediaStreamTrack }) {
  const ref = useRef<HTMLAudioElement>(null);
  const [blocked, setBlocked] = useState(false);
  const play = () =>
    ref.current?.play().then(
      () => setBlocked(false),
      (error: Error) => setBlocked(error.name === "NotAllowedError"),
    );
  useEffect(() => {
    if (!ref.current) return;
    ref.current.srcObject = new MediaStream([track]);
    void play();
  }, [track]);
  return (
    <>
      <audio ref={ref} />
      {blocked && (
        <button type="button" className={`${button.primary} absolute top-1/2 left-1/2 -translate-x-1/2`} onClick={() => void play()}>
          Tap to hear
        </button>
      )}
    </>
  );
}

function SelfView({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return <video ref={ref} autoPlay muted playsInline className="absolute right-3 bottom-3 w-24 -scale-x-100 rounded-lg bg-slate-800 sm:w-40" />;
}
