// Runs the web app on this PC and forwards its server calls, as the real server's proxy does.
//   node scripts/serve.mjs          serves the built app (out/)
//   node scripts/serve.mjs --dev    runs `next dev` behind it, with reload on save
// CALL_SERVER chooses the call server, PORT the local port.
import { spawn } from "node:child_process";
import { createReadStream, statSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { createRequire } from "node:module";
import { extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const out = join(root, "out");
const port = Number(process.env.PORT || 3000);
const callServer = new URL(process.env.CALL_SERVER || "https://dhruva-calls.duckdns.org");
const dev = process.argv.includes("--dev") ? new URL(`http://127.0.0.1:${port + 1}`) : null;

const API = /^\/(v1\/|simulcast|call-log|metrics)/;
const OWN_ORIGINS = [`http://localhost:${port}`, `http://127.0.0.1:${port}`];
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".txt": "text/plain; charset=utf-8",
  ".ico": "image/x-icon",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
};
// The same headers as the server's Caddyfile (the frame worker is a file of this site, so script-src covers it), so that a rule that breaks the app shows up here.
const HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Permissions-Policy": "camera=(self), microphone=(self)",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self' blob:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'",
};

if (dev) {
  const next = createRequire(import.meta.url).resolve("next/dist/bin/next");
  const child = spawn(process.execPath, [next, "dev", "-p", dev.port, "-H", dev.hostname], {
    cwd: root,
    stdio: "inherit",
  });
  child.on("exit", (code) => process.exit(code ?? 1));
  process.on("exit", () => child.kill());
}

/** Another website open in the same browser must not be able to use this forwarder. */
const foreign = (req) => req.headers.origin !== undefined && !OWN_ORIGINS.includes(req.headers.origin);

function forward(req, target) {
  const headers = { ...req.headers, host: target.host };
  // The server accepts a web request only from its own address.
  if (headers.origin) headers.origin = target.origin;
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  return send(new URL(req.url, target), { method: req.method, headers });
}

function serveFile(req, res) {
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, "http://local").pathname);
  } catch {
    res.writeHead(400).end();
    return;
  }
  const wanted = join(out, path);
  const candidates = wanted === out || wanted.startsWith(out + sep) ? [wanted, `${wanted}.html`, join(wanted, "index.html")] : [];
  const file = candidates.find((f) => statSync(f, { throwIfNoEntry: false })?.isFile());
  if (!file) {
    res.writeHead(404, { "Content-Type": "text/plain" }).end("not found (was the app built? npm run build)");
    return;
  }
  res.writeHead(200, { ...HEADERS, "Content-Type": TYPES[extname(file)] ?? "application/octet-stream" });
  createReadStream(file).pipe(res);
}

const server = createServer((req, res) => {
  const isApi = API.test(req.url);
  if (isApi && foreign(req)) {
    res.writeHead(403).end();
    return;
  }
  const target = isApi ? callServer : dev;
  if (!target) return serveFile(req, res);
  const upstream = forward(req, target);
  upstream.on("response", (answer) => {
    res.writeHead(answer.statusCode, answer.headers);
    answer.pipe(res);
  });
  upstream.on("error", () => {
    if (!res.headersSent) res.writeHead(502, { "Content-Type": "text/plain" });
    res.end("the server cannot be reached");
  });
  req.pipe(upstream);
});

server.on("upgrade", (req, socket, head) => {
  const isApi = API.test(req.url);
  const target = isApi ? callServer : dev;
  if (!target || (isApi && foreign(req))) {
    socket.destroy();
    return;
  }
  const upstream = forward(req, target);
  upstream.on("upgrade", (answer, upstreamSocket, upstreamHead) => {
    const lines = [`HTTP/1.1 101 Switching Protocols`];
    for (let i = 0; i < answer.rawHeaders.length; i += 2) lines.push(`${answer.rawHeaders[i]}: ${answer.rawHeaders[i + 1]}`);
    socket.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (upstreamHead.length) socket.write(upstreamHead);
    if (head.length) upstreamSocket.write(head);
    upstreamSocket.pipe(socket).pipe(upstreamSocket);
    upstreamSocket.on("error", () => socket.destroy());
    socket.on("error", () => upstreamSocket.destroy());
  });
  upstream.on("response", () => socket.destroy());
  upstream.on("error", () => socket.destroy());
  upstream.end();
});

server.listen(port, "127.0.0.1", () => {
  console.log(`web app: http://localhost:${port}  ->  call server ${callServer.origin}`);
});
