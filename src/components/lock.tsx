"use client";

import { useState } from "react";
import type { Lock } from "@/lib/e2ee/key-manager";
import { button } from "./ui";

/** What this browser itself knows about the call's encryption (server docs group-call/16). */
export function LockBadge({ lock, nameOf, onAccept }: { lock: Lock; nameOf: (userId: string) => string; onAccept: () => void }) {
  const [open, setOpen] = useState(false);
  if (lock.state === "none") return null;
  const names = (ids: string[]) => ids.map(nameOf).join(", ");
  const text = {
    securing: "Securing…",
    encrypted: "🔒 End-to-end encrypted",
    unverified: `Security key changed: ${names(lock.changed)}. Compare the security code.`,
    cannot_decrypt: `Can't decrypt: ${names(lock.cannot)}`,
  }[lock.state];
  return (
    <div className="pointer-events-auto w-fit max-w-full space-y-1 rounded bg-black/60 px-2 py-1 text-sm">
      <p role="status" data-testid="lock" data-state={lock.state}>
        {text}
      </p>
      <div className="flex gap-2">
        {lock.code && (
          <button type="button" className="underline" aria-expanded={open} onClick={() => setOpen(!open)}>
            Security code
          </button>
        )}
        {lock.state === "unverified" && (
          <button type="button" className={button.quiet} onClick={onAccept}>
            Continue
          </button>
        )}
      </div>
      {open && lock.code && (
        <>
          <p className="font-mono text-base" data-testid="security-code">
            {lock.code}
          </p>
          <p className="max-w-xs text-slate-400">The same numbers on every screen mean nobody swapped a key. Read them out to compare.</p>
        </>
      )}
    </div>
  );
}
