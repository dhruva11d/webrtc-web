# Calls: the web app

The browser version of the Android call app, for the same server (`D:\webrtc-call-app`). Sign in or register,
connect with an invite code, and make or receive one-to-one video calls with the app or another browser.

## Use it from this PC

```powershell
npm install
npm run local          # then open http://localhost:3000
```

This serves the app on your PC and forwards its server calls to the cloud server, so nothing needs deploying.
For another server: `$env:CALL_SERVER = "http://127.0.0.1:8099"; npm run local`.
While changing code, `npm run dev` does the same with reload on save.

## Put it on the server

Once, from `D:\webrtc-call-app` (it installs the web server's settings and restarts the call server):

```powershell
.\deploy\cloud\deploy.ps1 -Server ubuntu@IP -Domain NAME.duckdns.org -Key C:\keys\oracle.key -Arch amd64
```

Then, from this folder, every time the web app changes:

```powershell
.\deploy.ps1 -Server ubuntu@IP -Domain NAME.duckdns.org -Key C:\keys\oracle.key
```

## Good to know

- **Use a different account in the browser than on your phone.** One account can be connected once: a second
  connection takes over the first.
- A browser gets no push: it rings only while the page is open.
- Camera and microphone work only on `https://` or `http://localhost`.
- The app and the server must share one address: the server refuses a web page from anywhere else.

## Check

```powershell
npm run check          # types, lint, unit tests, build
```

The end-to-end test makes real calls between two Chrome windows with fake cameras. It needs the server on this
PC (in `D:\webrtc-call-app`: `.\db\up.ps1`, then `go run ./cmd/api -addr 127.0.0.1:8099`), then:

```powershell
npm run build
npm run e2e
```

## How it is put together

| Where | What |
|---|---|
| `src/stores/call-controller.ts` | The call as the server describes it (a Zustand store). It decides nothing itself |
| `src/stores/media-controller.ts` | Joining the media room, retrying, mute and camera (a Zustand store) |
| `src/lib/events-client.ts` | The live connection: sign-in, pings, reconnect, replies |
| `src/lib/session.ts` | Login and token refresh, one at a time across tabs |
| `src/lib/media-engine.ts` | Camera, WebRTC connections, three video sizes |
| `src/components/` | The screens. Server lists use TanStack Query |

The protocol is `docs/PROTOCOL.md` in the server's repository.
# webrtc-web

## Hosting on Vercel (instead of the call server)

`vercel.json` sends the app's normal calls (`/v1/*`, `/simulcast*`) on to the call server, and the page opens
its events socket straight to the server (Vercel cannot forward sockets). The server must list the page:

```powershell
.\deploy\cloud\deploy.ps1 -Server ubuntu@<ip> -Domain <domain> -Key <key> -Arch amd64 -WebOrigin https://<project>.vercel.app
```

(run from the server's folder). Then `vercel deploy --prod` here. Without that server step, the page loads and
signs in, but incoming calls never ring (the socket is refused with 403). Media goes straight to the server
over UDP, not through Vercel. Every Vercel-forwarded request reaches the server from Vercel's addresses, so the
server's per-address limits are shared by all web users.
