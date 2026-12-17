// Five real browsers with fake cameras hold a group call through a real call server on this PC, then a 1:1 call that
// grows into a group. Start the server with group calls on (GROUP_CALLS=on), then: npm run build && npm run e2e:group
// Or let the test start it: CALL_SERVER_BIN=<a built cmd/api> with CALL_DATABASE_URL set. It then also restarts the
// server in the middle of the call and times how long people are away.
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const port = 3100;
const base = `http://localhost:${port}`;
const callServer = process.env.CALL_SERVER || "http://127.0.0.1:8099";
// It creates accounts: never against the real server by accident.
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(callServer)) throw new Error("e2e runs against a local server only");

const serverBin = process.env.CALL_SERVER_BIN;
let api = null;
async function startServer() {
  api = spawn(serverBin, ["-addr", new URL(callServer).host, "-group-calls", ...(process.env.E2EE === "1" ? ["-e2ee"] : [])], { stdio: "ignore" });
  for (let tries = 0; tries < 100; tries++) {
    if (api.exitCode !== null) break;
    try {
      await fetch(callServer);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  api.kill();
  throw new Error("the call server did not start");
}
async function stopServer() {
  const gone = new Promise((resolve) => api.once("exit", resolve));
  api.kill();
  await gone;
}
process.on("exit", () => api?.kill());
if (serverBin) await startServer();

const serve = spawn(process.execPath, [fileURLToPath(new URL("../scripts/serve.mjs", import.meta.url))], {
  env: { ...process.env, PORT: String(port), CALL_SERVER: callServer },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve, reject) => {
  serve.stdout.once("data", resolve);
  serve.once("exit", () => reject(new Error("the web server did not start")));
});

// E2EE=1 expects the server to encrypt calls (E2EE_CALLS=on): every page must then show the lock, and the same code.
const e2ee = process.env.E2EE === "1";
const lockState = (page, state) => page.locator(`[data-testid="lock"][data-state="${state}"]`).waitFor();

async function allEncrypted(pages, what) {
  if (!e2ee) return;
  for (const page of pages) await lockState(page, "encrypted");
  const codes = [];
  for (const page of pages) {
    const open = page.getByRole("button", { name: "Security code" });
    await open.click();
    codes.push(await page.getByTestId("security-code").textContent());
    await open.click();
  }
  if (new Set(codes).size !== 1) throw new Error(`${what}: the security codes differ`);
  step(`${what}: every page shows the lock and the same security code`);
}

// TCP_ONLY=1 takes every UDP address out of what browser and server tell each other, as if the network blocked UDP
// (the server then needs TCP_MEDIA_PORT).
const tcpOnly = process.env.TCP_ONLY === "1";
const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "chrome",
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});

const problems = [];
const password = "correct horse battery staple";
const run = Date.now().toString(36);
const step = (text) => console.log(`ok  ${text}`);
const results = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(results, { recursive: true });

function blockUdp() {
  const strip = (sdp) => sdp.replace(/^a=candidate:\S+ \d+ udp .*\r?\n/gim, "");
  const pc = RTCPeerConnection.prototype;
  const local = Object.getOwnPropertyDescriptor(pc, "localDescription").get;
  Object.defineProperty(pc, "localDescription", {
    get() {
      const d = local.call(this);
      return d && { type: d.type, sdp: strip(d.sdp) };
    },
  });
  const apply = pc.setRemoteDescription;
  pc.setRemoteDescription = function (d) {
    return apply.call(this, { type: d.type, sdp: strip(d.sdp) });
  };
}

async function person(name) {
  const context = await browser.newContext({ permissions: ["camera", "microphone"], viewport: { width: 1100, height: 750 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  if (tcpOnly) await page.addInitScript(blockUdp);
  page.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
  page.on("console", (message) => {
    const text = message.text();
    if (text.includes("Content Security Policy") || text.includes("join failed")) problems.push(`${name}: ${text}`);
  });
  await page.goto(base);
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Username").fill(`g_${name}_${run}`);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Ready for calls").waitFor();
  return page;
}

async function connect(host, other) {
  const before = (await host.getByTestId("invite-code").count()) ? await host.getByTestId("invite-code").textContent() : "";
  await host.getByRole("button", { name: "Create my invite code" }).click();
  await host.waitForFunction((old) => {
    const code = document.querySelector('[data-testid="invite-code"]')?.textContent;
    return code && code !== old;
  }, before);
  await other.getByLabel("Invite code").fill(await host.getByTestId("invite-code").textContent());
  await other.getByRole("button", { name: "Connect", exact: true }).click();
  await other.getByText(/Connected to/).waitFor();
}

/** How many tiles show a picture that is moving. */
async function moving(page) {
  const times = () => page.evaluate(() => [...document.querySelectorAll("button[aria-pressed] video")].map((v) => (v.videoWidth ? v.currentTime : -1)));
  const before = await times();
  await page.waitForTimeout(1200);
  return (await times()).filter((t, i) => t > (before[i] ?? Infinity)).length;
}

async function shows(page, tiles, what) {
  const until = Date.now() + 30_000;
  let seen = -1;
  while (Date.now() < until) {
    seen = await moving(page);
    if (seen === tiles) return;
  }
  throw new Error(`${what}: ${seen} moving pictures, wanted ${tiles}`);
}

/** How many tiles decoded a new frame in the last 1.2 s. A frozen picture does not count, whatever its clock says. */
async function decoding(page) {
  const frames = () => page.evaluate(() => [...document.querySelectorAll("button[aria-pressed] video")].map((v) => v.getVideoPlaybackQuality().totalVideoFrames));
  const before = await frames();
  await page.waitForTimeout(1200);
  return (await frames()).filter((n, i) => n > (before[i] ?? Infinity)).length;
}

async function restartDuringTheCall(pages, names) {
  if (!serverBin) return;
  await stopServer();
  await pages[0].waitForTimeout(3000);
  const down = Date.now();
  await startServer();
  const took = await Promise.all(
    pages.map(async (page, i) => {
      while (Date.now() - down < 90_000) {
        if ((await decoding(page)) === 3) return (Date.now() - down) / 1000;
      }
      throw new Error(`${names[i]} never got the pictures back after the restart`);
    }),
  );
  const slowest = Math.max(...took);
  step(`the server was restarted during the call: the first was back after ${Math.min(...took).toFixed(0)} s, the last after ${slowest.toFixed(0)} s`);
  await allEncrypted(pages, "after the restart");
  if (slowest > 20) throw new Error(`the last person was away ${slowest.toFixed(0)} s; the target is 20`);
}

/**
 * T-A11Y-01 for what is on the screen now: every control has a name a screen reader can say, and the Tab key reaches it.
 */
async function accessible(page, screen) {
  const found = await page.evaluate(() => {
    const controls = [...document.querySelectorAll("button, a[href], input, select, textarea, [role=button]")].filter(
      (e) => !e.disabled && e.type !== "hidden" && e.checkVisibility({ visibilityProperty: true }) && !e.closest("[inert], nextjs-portal"),
    );
    const text = (e) => (e?.textContent ?? "").trim();
    const name = (e) =>
      e.getAttribute("aria-label")?.trim() ||
      (e.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => text(document.getElementById(id))).join(" ").trim() ||
      [...(e.labels ?? [])].map(text).join(" ").trim() ||
      (["INPUT", "SELECT", "TEXTAREA"].includes(e.tagName) ? "" : text(e)) ||
      e.title?.trim();
    controls.forEach((e, i) => e.setAttribute("data-a11y", String(i)));
    return { count: controls.length, unnamed: controls.filter((e) => !name(e)).map((e) => e.outerHTML.slice(0, 160)) };
  });
  if (found.unnamed.length) throw new Error(`${screen}: controls a screen reader cannot name:\n  ${found.unnamed.join("\n  ")}`);
  if (!found.count) throw new Error(`${screen}: no controls found, so nothing was checked`);
  const reached = new Set();
  await page.evaluate(() => document.activeElement?.blur());
  for (let i = 0; i < found.count * 2 + 10 && reached.size < found.count; i++) {
    await page.keyboard.press("Tab");
    const at = await page.evaluate(() => document.activeElement?.getAttribute("data-a11y"));
    if (at !== null && at !== undefined) reached.add(at);
  }
  const missed = await page.evaluate(
    (seen) => [...document.querySelectorAll("[data-a11y]")].filter((e) => !seen.includes(e.dataset.a11y) && e.type !== "radio").map((e) => e.outerHTML.slice(0, 160)),
    [...reached],
  );
  await page.evaluate(() => document.querySelectorAll("[data-a11y]").forEach((e) => e.removeAttribute("data-a11y")));
  if (missed.length) throw new Error(`${screen}: controls the Tab key does not reach:\n  ${missed.join("\n  ")}`);
  step(`${screen}: all ${found.count} controls have a name and are reached with the Tab key`);
}

try {
  const names = ["Asha", "Ben", "Cara", "Dev", "Esha"];
  const [asha, ben, cara, dev, esha] = await Promise.all(names.map(person));
  const others = [ben, cara, dev, esha];
  for (const other of others) await connect(asha, other);
  step("five people registered, four connected with the first");

  await asha.reload();
  await asha.getByRole("button", { name: "New group call" }).waitFor();
  await accessible(asha, "home");
  await asha.getByRole("button", { name: "New group call" }).click();
  await accessible(asha, "choosing people");
  for (const name of names.slice(1)) await asha.getByRole("checkbox", { name }).check();
  await asha.getByRole("button", { name: "Call 4 people" }).click();
  await ben.getByText("group call with 3 others").waitFor();
  await accessible(ben, "a group call ringing");
  for (const page of others) {
    await page.getByText("group call with 3 others").waitFor();
    await page.getByRole("button", { name: "Accept" }).click();
  }
  step("group call started and accepted by four");

  for (const [i, page] of [asha, ...others].entries()) {
    await shows(page, 3, names[i]);
    await page.getByText("+1", { exact: true }).waitFor();
    await page.waitForFunction(() => document.querySelectorAll("audio").length === 4);
  }
  step("everybody sees three moving pictures, a +1 tile and has four voices");
  await allEncrypted([asha, ...others], "group of five");
  if (!e2ee && (await asha.getByTestId("lock").count())) throw new Error("a lock on a call that is not encrypted");
  await asha.screenshot({ path: `${results}group-main.png` });
  const limited = (page) => page.getByText("Limited network: pictures are smaller.");
  if (tcpOnly) {
    for (const page of [asha, ...others]) await limited(page).waitFor();
    step("everybody is on TCP and is told so");
  } else if (await limited(asha).count()) {
    throw new Error("a browser with UDP is told its network is limited");
  }

  await accessible(asha, "in a group call");
  await asha.getByRole("button", { name: "All people" }).click();
  await shows(asha, 4, "all people");
  await accessible(asha, "all people");
  await asha.screenshot({ path: `${results}group-all.png` });
  await asha.getByRole("button", { name: "Back" }).click();
  step("the all people view shows four");

  await ben.getByRole("button", { name: "Mute", exact: true }).click();
  await asha.getByRole("button", { name: /^Ben.*muted/ }).waitFor();
  step("a mute is shown to the others");

  await asha.getByRole("button", { name: /speaking/ }).first().waitFor();
  step("somebody is shown as speaking");

  await restartDuringTheCall([asha, ...others], names);

  await esha.getByRole("button", { name: "Leave" }).click();
  await asha.getByText("Group call · 4 people").waitFor();
  await shows(asha, 3, "after one left");
  step("one left and the others go on");
  await allEncrypted([asha, ben, cara, dev], "after the key changed");
  if (e2ee) await shows(asha, 3, "after the new key");

  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Leave" }).click();
  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Create my invite code" }).waitFor();
  await asha.waitForTimeout(1500); // a late snapshot must not put anyone back
  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Leave" }).waitFor({ state: "hidden" });
  step("everybody left");

  await asha.getByRole("button", { name: "Call Ben" }).click();
  await ben.getByText("is calling you").waitFor();
  await accessible(ben, "a call ringing");
  await ben.getByRole("button", { name: "Accept" }).click();
  await ben.getByRole("button", { name: "Hang up" }).waitFor();
  await accessible(ben, "in a 1:1 call");
  await asha.getByRole("button", { name: "Add person" }).click();
  await asha.getByRole("checkbox", { name: "Cara" }).check();
  await asha.getByRole("button", { name: "Add", exact: true }).click();
  await cara.getByRole("button", { name: "Accept" }).click();
  for (const [i, page] of [asha, ben, cara].entries()) await shows(page, 2, `upgraded ${names[i]}`);
  step("a 1:1 call grew into a group of three");
  await allEncrypted([asha, ben, cara], "the upgraded call");
  await cara.screenshot({ path: `${results}group-upgraded.png` });

  // Dev opens the host's link like anyone would, then presses Join.
  await asha.getByRole("button", { name: "Invite link" }).click();
  const link = await asha.getByTestId("invite-link").textContent();
  await accessible(asha, "the invite link");
  await asha.getByRole("button", { name: "Close" }).click();
  await dev.goto(link.replace(/^https?:\/\/[^/]+/, base));
  await dev.getByRole("button", { name: "Join", exact: true }).click();
  await asha.getByText("Group call · 4 people").waitFor();
  await shows(dev, 3, "joined by link");
  step("a person joins with the link");
  await allEncrypted([asha, ben, cara, dev], "with the person from the link");

  await asha.getByRole("button", { name: "Remove Dev from the call" }).click();
  await asha.getByRole("button", { name: "Yes, remove Dev from the call" }).click();
  await dev.getByText("The host removed you from the call.").waitFor();
  await asha.getByText("Group call · 3 people").waitFor();
  await dev.getByRole("button", { name: "Close" }).click();
  await dev.getByLabel("Call link").fill(link);
  await dev.getByRole("button", { name: "Join", exact: true }).click();
  await dev.getByText("The host removed you from this call.").waitFor();
  step("a removed person is out and the link does not bring them back");

  await asha.getByRole("button", { name: "End for all" }).click();
  await asha.getByRole("button", { name: "Yes, end for all" }).click();
  for (const page of [ben, cara]) await page.getByText("The host ended the call.").waitFor();
  step("the host ends the call for everyone");

  if (problems.length) throw new Error(problems.join("\n"));
  console.log("group e2e passed");
} catch (error) {
  console.error("FAILED:", error.message);
  for (const [i, context] of browser.contexts().entries()) await context.pages()[0]?.screenshot({ path: `${results}group-fail-${i}.png` });
  if (problems.length) console.error(problems.join("\n"));
  process.exitCode = 1;
} finally {
  await browser.close();
  serve.kill();
  api?.kill();
}
