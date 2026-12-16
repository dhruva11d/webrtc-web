"use client";

import { AuthForm } from "@/components/auth-form";
import { CallScreen } from "@/components/call-screen";
import { GroupScreen } from "@/components/group-screen";
import { Home } from "@/components/home";
import { useAccount } from "@/components/providers";

export default function Page() {
  const { status } = useAccount();
  if (status === "loading") return <p className="m-auto text-slate-400">Loading…</p>;
  if (status === "signedOut") return <AuthForm />;
  return (
    <>
      <Home />
      <CallScreen />
      <GroupScreen />
    </>
  );
}
