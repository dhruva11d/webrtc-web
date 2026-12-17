"use client";

import { useEffect, useRef, useState } from "react";
import { errorText, endReasonText } from "@/lib/messages";
import { ring } from "@/lib/ringtone";
import type { CallData } from "@/stores/call-controller";
import { AddPeople } from "./add-people";
import { LockBadge } from "./lock";
import { useApp, useCall, useGroup, useLock, useMedia } from "./providers";
import { button } from "./ui";

const overlay = "fixed inset-0 z-10 flex flex-col bg-slate-950";
const centered = `${overlay} items-center justify-center gap-6 p-6 text-center`;

export function CallScreen() {
  const { call } = useApp();
  const state = useCall();
  useIncomingAlert(state.kind === "ongoing" && state.call.incoming && state.call.phase === "ringing" ? state.call : null);
  useLeaveWarning(state.kind === "ongoing");

  if (state.kind === "idle") return null;

  if (state.kind === "over") {
    return (
      <div className={centered}>
        <h2 className="text-2xl">{state.call.peer.display_name}</h2>
        <p role="status">{endReasonText(state.reason)}</p>
        <button type="button" className={button.quiet} onClick={() => call.dismiss()}>
          Close
        </button>
      </div>
    );
  }

  const peer = state.kind === "starting" ? state.peer : state.call.peer;
  const incoming = state.kind === "ongoing" && state.call.incoming;
  const ringing = state.kind === "starting" || state.call.phase === "ringing";

  if (ringing) {
    const status = incoming
      ? "is calling you"
      : state.kind === "ongoing" && state.call.peerRinging
        ? "Ringing…"
        : "Calling…";
    return (
      <div className={centered}>
        <h2 className="text-2xl">{peer.display_name}</h2>
        <p role="status">{status}</p>
        {state.kind === "ongoing" && state.errorCode && <p className="text-red-400">{errorText(state.errorCode)}</p>}
        <div className="flex gap-4">
          {incoming && (
            <button type="button" className={button.success} onClick={() => void call.accept()}>
              Accept
            </button>
          )}
          <button type="button" className={button.danger} onClick={() => void call.hangUp()}>
            {incoming ? "Decline" : "Cancel"}
          </button>
        </div>
      </div>
    );
  }

  return <Talking data={state.call} errorCode={state.errorCode} />;
}

function Talking({ data, errorCode }: { data: CallData; errorCode?: string }) {
  const { call, media } = useApp();
  const { status, muted, cameraOff, hasCamera, local, remote } = useMedia();
  const [showStats, setShowStats] = useState(false);
  const [adding, setAdding] = useState(false);
  const { app, groupsOn } = { app: useApp(), groupsOn: useGroup().enabled };
  const lock = useLock();

  const notices = [
    data.phase === "connecting" && "Connecting…",
    data.phase === "reconnecting" && "Reconnecting…",
    status === "retrying" && "Video failed, trying again…",
    status === "denied" && "Allow the camera and microphone for this page, then try again.",
    !hasCamera && "No camera found: they can hear you but not see you.",
    data.peerMuted && `${data.peer.display_name} muted their microphone.`,
    data.peerCameraOff && `${data.peer.display_name} turned their camera off.`,
    errorCode && errorText(errorCode),
  ].filter((notice): notice is string => Boolean(notice));

  return (
    <div className={overlay}>
      <div className="relative min-h-0 flex-1">
        <RemoteVideo stream={remote} />
        {!remote && <p className="absolute inset-0 m-auto h-fit text-center text-slate-400">Waiting for video…</p>}
        <div className="absolute top-3 left-3 space-y-1">
          <h2 className="w-fit rounded bg-black/60 px-2 py-1 font-semibold">{data.peer.display_name}</h2>
          <LockBadge lock={lock} nameOf={() => data.peer.display_name} onAccept={() => app.keys?.accept()} />
          {notices.map((notice) => (
            <p key={notice} role="status" className="w-fit rounded bg-black/60 px-2 py-1 text-sm">
              {notice}
            </p>
          ))}
          {showStats && <Stats />}
        </div>
        <LocalVideo stream={local} />
      </div>
      <div className="flex flex-wrap justify-center gap-2 p-3">
        {status === "denied" && (
          <button type="button" className={button.primary} onClick={() => call.renewMedia()}>
            Try again
          </button>
        )}
        <button type="button" className={button.quiet} aria-pressed={muted} onClick={() => call.toggleMute()}>
          {muted ? "Unmute" : "Mute"}
        </button>
        <button
          type="button"
          className={button.quiet}
          aria-pressed={cameraOff}
          onClick={() => call.toggleCamera()}
          disabled={!hasCamera}
        >
          {cameraOff ? "Camera on" : "Camera off"}
        </button>
        <button type="button" className={button.quiet} onClick={() => void media.switchCamera()} disabled={!hasCamera}>
          Flip
        </button>
        <button type="button" className={button.quiet} aria-pressed={showStats} onClick={() => setShowStats(!showStats)}>
          Stats
        </button>
        {adding && (
          <AddPeople
            already={[data.peer.id]}
            onClose={() => setAdding(false)}
            onAdd={(ids) => void app.group.invite(data.id, ids)}
          />
        )}
        {groupsOn && data.phase === "active" && (
          <button type="button" className={button.quiet} onClick={() => setAdding(true)}>
            Add person
          </button>
        )}
        <button type="button" className={button.danger} onClick={() => void call.hangUp()}>
          Hang up
        </button>
      </div>
    </div>
  );
}

function RemoteVideo({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  const [blocked, setBlocked] = useState(false);

  const play = () =>
    ref.current?.play().then(
      () => setBlocked(false),
      // A browser refuses sound on a page nobody has touched yet, for example after a reload.
      (error: Error) => setBlocked(error.name === "NotAllowedError"),
    );

  useEffect(() => {
    if (!ref.current) return;
    ref.current.srcObject = stream;
    if (stream) void play();
  }, [stream]);

  return (
    <>
      <video ref={ref} data-testid="remote-video" playsInline className="h-full w-full object-contain" />
      {blocked && (
        <button
          type="button"
          className={`${button.primary} absolute inset-0 m-auto h-fit w-fit`}
          onClick={() => void play()}
        >
          Tap to hear
        </button>
      )}
    </>
  );
}

function LocalVideo({ stream }: { stream: MediaStream | null }) {
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream;
  }, [stream]);
  return (
    <video
      ref={ref}
      autoPlay
      muted
      playsInline
      className="absolute right-3 bottom-3 w-32 -scale-x-100 rounded-lg bg-slate-800 sm:w-56"
    />
  );
}

function Stats() {
  const { media } = useApp();
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    const timer = setInterval(() => void media.stats().then(setLines), 1000);
    return () => clearInterval(timer);
  }, [media]);
  return (
    <pre className="rounded bg-black/70 p-2 text-xs" data-testid="stats">
      {lines.join("\n") || "reading…"}
    </pre>
  );
}

/** Sound, tab title and, if allowed, a notification while a call rings here. */
function useIncomingAlert(call: CallData | null) {
  const id = call?.id;
  const name = call?.peer.display_name;
  useEffect(() => {
    if (!id) return;
    const stopRinging = ring();
    const title = document.title;
    document.title = `${name} is calling`;
    let notification: Notification | undefined;
    if (typeof Notification !== "undefined" && Notification.permission === "granted" && document.hidden) {
      try {
        notification = new Notification(`${name} is calling`, { tag: id });
        notification.onclick = () => window.focus();
      } catch {
        // Some mobile browsers allow notifications only from a service worker.
      }
    }
    return () => {
      stopRinging();
      document.title = title;
      notification?.close();
    };
  }, [id, name]);
}

function useLeaveWarning(inCall: boolean) {
  useEffect(() => {
    if (!inCall) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [inCall]);
}
