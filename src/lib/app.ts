import { createStore } from "zustand/vanilla";
import { CallController } from "../stores/call-controller";
import { GroupController } from "../stores/group-controller";
import { MediaController } from "../stores/media-controller";
import { createApi } from "./api";
import { EventsClient } from "./events-client";
import { BrowserGroupEngine } from "./group-engine";
import { createHttp } from "./http";
import { BrowserMediaEngine } from "./media-engine";
import { browserLock, browserSessionStore, SESSION_KEY, SessionManager } from "./session";
import { createSfu } from "./sfu-client";
import { workerTimers } from "./timers";
import type { LinkStatus, User } from "./types";

export type AccountState = {
  status: "loading" | "signedOut" | "signedIn";
  user: User | null;
  link: LinkStatus;
};

/** Wires the parts together. Only in a browser: it opens a worker and reads the saved login. */
function createApp() {
  const http = createHttp();
  const session = new SessionManager(http, browserSessionStore, browserLock);
  const api = createApi(http, session);
  const timers = workerTimers();
  const account = createStore<AccountState>(() => ({ status: "loading", user: null, link: "offline" }));

  const events = new EventsClient({
    connect: () => {
      // On Vercel, the page is not on the call server and Vercel cannot forward sockets: it names the server.
      const url = new URL("/v1/events", process.env.NEXT_PUBLIC_EVENTS_ORIGIN || location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return new WebSocket(url) as unknown as ReturnType<ConstructorParameters<typeof EventsClient>[0]["connect"]>;
    },
    accessToken: () => session.accessToken(),
    stillSignedIn: async () => {
      // A refused socket may only mean an old token: asking for anything refreshes it, or ends the login.
      await api.connections();
      return true;
    },
    timers,
  });
  const media = new MediaController(createSfu(http), () => new BrowserMediaEngine(), timers);
  const call = new CallController(events, api.getCall, media, timers);
  const group = new GroupController(events, createSfu(http), () => new BrowserGroupEngine(), timers, () => account.getState().user?.id ?? null);
  call.onUpgrade = (muted, cameraOff) => group.carryOver(muted, cameraOff);

  events.onStatus((link) => {
    account.setState({ link });
    if (link === "signedOut") void session.logout();
    // Another tab or device took the line: this one must stop using the camera for the call too.
    if (link === "replaced") {
      call.reset();
      group.reset();
    }
  });

  session.subscribe((current) => {
    if (current) {
      account.setState({ status: "signedIn", user: current.user });
      events.start();
    } else {
      events.stop();
      call.reset();
      group.reset();
      account.setState({ status: "signedOut", user: null });
    }
  });

  window.addEventListener("storage", (event) => {
    if (event.key === SESSION_KEY) session.sync();
  });

  void session.restore();

  return { session, api, events, media, call, group, account };
}

export type App = ReturnType<typeof createApp>;

let app: App | null = null;

export function getApp(): App {
  return (app ??= createApp());
}
