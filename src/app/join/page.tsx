"use client";

import { useEffect } from "react";
import { PENDING_JOIN } from "@/lib/join";

/** A join link lands here. The part after "#" is never sent to a server; it is kept in this tab only. */
export default function JoinPage() {
  useEffect(() => {
    const code = location.hash.slice(1);
    if (code) sessionStorage.setItem(PENDING_JOIN, code);
    location.replace("/");
  }, []);
  return <p className="m-auto text-slate-400">Opening…</p>;
}
