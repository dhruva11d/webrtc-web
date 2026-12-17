"use client";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createContext, useContext, useEffect, useState, useSyncExternalStore } from "react";
import { useStore } from "zustand";
import { createStore } from "zustand/vanilla";
import { type App, getApp } from "@/lib/app";
import type { Lock } from "@/lib/e2ee/key-manager";

const AppContext = createContext<App | null>(null);
const never = () => () => {};

export function useApp(): App {
  const app = useContext(AppContext);
  if (!app) throw new Error("useApp outside Providers");
  return app;
}

export const useAccount = () => useStore(useApp().account);
export const useCall = () => useStore(useApp().call.store, (s) => s.call);
export const useMedia = () => useStore(useApp().media.store);
export const useGroup = () => useStore(useApp().group.store);

/** For a browser that cannot encrypt: there is never a lock. */
const noLock = createStore<Lock>(() => ({ state: "none", cannot: [], changed: [], code: null }));
export const useLock = () => useStore(useApp().keys?.store ?? noLock);

export function Providers({ children }: { children: React.ReactNode }) {
  const [queryClient] = useState(() => new QueryClient({ defaultOptions: { queries: { retry: 1 } } }));
  // The page is built ahead of time, where there is no browser: there the app does not exist yet.
  const app = useSyncExternalStore(never, getApp, () => null);

  useEffect(
    () =>
      app?.account.subscribe((now, before) => {
        // Nothing of the previous person may be shown to the next one.
        if (now.user?.id !== before.user?.id) queryClient.clear();
      }),
    [app, queryClient],
  );

  if (!app) return <p className="m-auto text-slate-400">Loading…</p>;
  return (
    <AppContext.Provider value={app}>
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    </AppContext.Provider>
  );
}
