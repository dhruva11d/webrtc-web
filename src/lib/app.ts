import { createStore } from "zustand/vanilla";
import { CallController } from "../stores/call-controller";
import { GroupController } from "../stores/group-controller";
import { MediaController } from "../stores/media-controller";
import { createApi } from "./api";
import { canEncryptFrames, WorkerFrames } from "./e2ee/frames";
import { KeyManager } from "./e2ee/key-manager";
import { browserMemory, browserPins, identityProvider } from "./e2ee/store";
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
  const me = () => account.getState().user?.id ?? null;
  // A browser that cannot change frames says nothing about encryption, and the server keeps its calls plain.
  const frames = canEncryptFrames() ? new WorkerFrames() : null;
  const identity = identityProvider(api, me);

  const events = new EventsClient({
    connect: () => {
      // On Vercel, the page is not on the call server and Vercel cannot forward sockets: it names the server.
      const url = new URL("/v1/events", process.env.NEXT_PUBLIC_EVENTS_ORIGIN || location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      return new WebSocket(url) as unknown as ReturnType<ConstructorParameters<typeof EventsClient>[0]["connect"]>;
    },
    accessToken: () => session.accessToken(),
    hello: frames
      ? async () => {
          const mine = await identity();
          return mine ? { caps: ["group", "e2ee"], device_id: mine.deviceId } : {};
        }
      : undefined,
    stillSignedIn: async () => {
      // A refused socket may only mean an old token: asking for anything refreshes it, or ends the login.
      await api.connections();
      return true;
    },
    timers,
  });
  const keys = frames
    ? new KeyManager({ events, identity, keysOf: api.e2eeKeys, pins: browserPins(me), memory: browserMemory(me), frames, timers, me })
    : undefined;
  const media = new MediaController(createSfu(http), (encrypted) => new BrowserMediaEngine(encrypted ? frames : null), timers);
  const call = new CallController(events, api.getCall, media, timers, keys);
  const group = new GroupController(events, createSfu(http), (encrypted) => new BrowserGroupEngine(encrypted ? frames : null), timers, me, Date.now, keys);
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

  return { session, api, events, media, call, group, account, keys };
}

export type App = ReturnType<typeof createApp>;

let app: App | null = null;

export function getApp(): App {
  return (app ??= createApp());
}
