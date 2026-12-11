"use client";

import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { errorCodeOf } from "@/lib/errors";
import { errorText } from "@/lib/messages";
import { useApp } from "./providers";
import { button, card, input } from "./ui";

export function AuthForm() {
  const { session } = useApp();
  const [registering, setRegistering] = useState(false);
  const submit = useMutation({
    mutationFn: async (form: FormData) => {
      const field = (name: string) => String(form.get(name) ?? "");
      const username = field("username").trim();
      if (registering) await session.register(username, field("display_name").trim(), field("password"));
      else await session.login(username, field("password"));
    },
  });

  return (
    <form
      className={`${card} m-auto w-full max-w-sm space-y-4`}
      onSubmit={(event) => {
        event.preventDefault();
        submit.mutate(new FormData(event.currentTarget));
      }}
    >
      <h1 className="text-xl font-semibold">{registering ? "Create an account" : "Sign in"}</h1>
      <label className="block space-y-1">
        <span className="text-sm text-slate-300">Username</span>
        <input name="username" className={input} autoComplete="username" autoCapitalize="none" required />
      </label>
      {registering && (
        <label className="block space-y-1">
          <span className="text-sm text-slate-300">Your name, as others see it</span>
          <input name="display_name" className={input} autoComplete="name" required />
        </label>
      )}
      <label className="block space-y-1">
        <span className="text-sm text-slate-300">Password</span>
        <input
          name="password"
          type="password"
          className={input}
          autoComplete={registering ? "new-password" : "current-password"}
          required
        />
      </label>
      {submit.error && (
        <p role="alert" className="text-sm text-red-400">
          {errorText(errorCodeOf(submit.error))}
        </p>
      )}
      <button type="submit" className={`${button.primary} w-full`} disabled={submit.isPending}>
        {registering ? "Create account" : "Sign in"}
      </button>
      <button
        type="button"
        className="w-full text-sm text-indigo-300 underline"
        onClick={() => {
          setRegistering(!registering);
          submit.reset();
        }}
      >
        {registering ? "I already have an account" : "Create an account"}
      </button>
    </form>
  );
}
