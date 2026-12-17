// Two real browsers with fake cameras make calls through a real call server running on this PC.
// First start the server (see README), then: npm run build && npm run e2e
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

const port = 3100;
const base = `http://localhost:${port}`;
const callServer = process.env.CALL_SERVER || "http://127.0.0.1:8099";
// It creates accounts: never against the real server by accident.
if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(callServer)) throw new Error("e2e runs against a local server only");

const serve = spawn(process.execPath, [fileURLToPath(new URL("../scripts/serve.mjs", import.meta.url))], {
  env: { ...process.env, PORT: String(port), CALL_SERVER: callServer },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve, reject) => {
  serve.stdout.once("data", resolve);
  serve.once("exit", () => reject(new Error("the web server did not start")));
});

const browser = await chromium.launch({
  channel: process.env.BROWSER_CHANNEL || "chrome",
  args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream", "--autoplay-policy=no-user-gesture-required"],
});

const problems = [];
const password = "correct horse battery staple";
const run = Date.now().toString(36);
const people = [];
const step = (text) => console.log(`ok  ${text}`);
const shot = (name) => fileURLToPath(new URL(`../test-results/${name}`, import.meta.url));

async function person(name) {
  const context = await browser.newContext({ permissions: ["camera", "microphone"] });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
  page.on("pageerror", (error) => problems.push(`${name}: ${error.message}`));
  page.on("console", (message) => {
    if (message.text().includes("Content Security Policy")) problems.push(`${name}: ${message.text()}`);
  });
  await page.goto(base);
  await page.getByRole("button", { name: "Create an account" }).click();
  await page.getByLabel("Username").fill(`e2e_${name}_${run}`);
  await page.getByLabel("Your name").fill(name);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: "Create account" }).click();
  await page.getByText("Ready for calls").waitFor();
  people.push(page);
  return page;
}

/** The other person's picture is on screen and still moving. */
async function seesVideo(page, who) {
  await page.waitForFunction(() => {
    const video = document.querySelector('[data-testid="remote-video"]');
    return video && video.videoWidth > 0 && video.currentTime > 0;
  });
  const at = () => page.evaluate(() => document.querySelector('[data-testid="remote-video"]').currentTime);
  const before = await at();
  await page.waitForTimeout(1500);
  if ((await at()) <= before) throw new Error(`${who}: the video stopped`);
}

// E2EE=1 expects the server to encrypt calls (E2EE_CALLS=on).
async function locked(what) {
  if (process.env.E2EE !== "1") return;
  for (const page of people) await page.locator('[data-testid="lock"][data-state="encrypted"]').waitFor();
  step(`${what}: both show the lock`);
}

try {
  const asha = await person("Asha");
  const ravi = await person("Ravi");
  step("two people registered and online");

  await asha.getByRole("button", { name: "Create my invite code" }).click();
  const code = await asha.getByTestId("invite-code").textContent();
  await ravi.getByLabel("Invite code").fill(code);
  await ravi.getByRole("button", { name: "Connect", exact: true }).click();
  await ravi.getByText("Connected to Asha.").waitFor();
  step("connected with an invite code");

  await asha.getByRole("button", { name: "Call Ravi" }).click();
  await ravi.getByText("is calling you").waitFor();
  await asha.getByText("Ringing…").waitFor();
  await ravi.getByRole("button", { name: "Accept" }).click();
  await seesVideo(asha, "Asha");
  await seesVideo(ravi, "Ravi");
  step("call answered: both see moving video");
  await locked("call answered");
  await asha.screenshot({ path: shot("in-call.png") });

  await asha.getByRole("button", { name: "Stats" }).click();
  await asha.getByTestId("stats").getByText(/recv \d+x\d+/).waitFor();
  await asha.waitForTimeout(3000);
  console.log((await asha.getByTestId("stats").textContent()).replace(/^/gm, "      "));
  step("statistics show media sent and received");

  await ravi.getByRole("button", { name: "Mute" }).click();
  await asha.getByText("Ravi muted their microphone.").waitFor();
  await ravi.getByRole("button", { name: "Unmute" }).click();
  await asha.getByText("Ravi muted their microphone.").waitFor({ state: "hidden" });
  step("mute is shown to the other side");

  await asha.reload();
  await seesVideo(asha, "Asha after reload");
  step("the call survived a page reload");
  await locked("after the reload");

  await asha.getByRole("button", { name: "Hang up" }).click();
  await ravi.getByText("Call ended.").waitFor();
  await ravi.getByRole("button", { name: "Close" }).click();
  await asha.getByRole("button", { name: "Close" }).click();
  step("hang up ends the call for both");

  await ravi.getByRole("button", { name: "Call Asha" }).click();
  await asha.getByRole("button", { name: "Decline" }).click();
  await ravi.getByText("Call declined.").waitFor();
  step("a declined call says so");
  await ravi.getByRole("button", { name: "Close" }).click();
  await asha.getByRole("button", { name: "Close" }).click();

  // A PC without a webcam.
  await ravi.addInitScript(() => {
    const open = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = (wanted) =>
      wanted.video ? Promise.reject(new DOMException("no camera", "NotFoundError")) : open(wanted);
  });
  await ravi.reload();
  await ravi.getByText("Ready for calls").waitFor();
  await ravi.screenshot({ path: shot("home.png"), fullPage: true });

  // The server closes a socket that is silent for 35 s: the pings must keep an idle page connected.
  await asha.waitForTimeout(45_000);
  await asha.getByText("Ready for calls").waitFor({ timeout: 1000 });
  await ravi.getByText("Ready for calls").waitFor({ timeout: 1000 });
  step("an idle page is still connected after 45 s");

  await asha.getByRole("button", { name: "Call Ravi" }).click();
  await ravi.getByRole("button", { name: "Accept" }).click();
  await ravi.getByText("No camera found").waitFor();
  await seesVideo(asha, "Asha, other side without a camera");
  await seesVideo(ravi, "Ravi, without a camera");
  step("a call from a PC without a camera still connects");
  await ravi.getByRole("button", { name: "Hang up" }).click();
  await asha.getByText("Call ended.").waitFor();

  if (problems.length) throw new Error(`page errors:\n${problems.join("\n")}`);
  console.log("PASS");
} catch (error) {
  process.exitCode = 1;
  console.error("FAIL", error.message, problems.join("\n"));
  for (const [i, page] of people.entries()) {
    await page.screenshot({ path: shot(`fail-${i}.png`) }).catch(() => {});
  }
} finally {
  // Remove the test accounts.
  for (const page of people) {
    await page
      .evaluate(async (password) => {
        const { access_token } = JSON.parse(localStorage.getItem("call.session"));
        const headers = { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" };
        await fetch("/v1/me", { method: "DELETE", headers, body: JSON.stringify({ password }) });
      }, password)
      .catch(() => {});
  }
  await browser.close();
  serve.kill();
}
