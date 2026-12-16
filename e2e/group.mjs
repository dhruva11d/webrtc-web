// Five real browsers with fake cameras hold a group call through a real call server on this PC, then a 1:1 call that
// grows into a group. Start the server with group calls on (GROUP_CALLS=on), then: npm run build && npm run e2e:group
import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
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
const step = (text) => console.log(`ok  ${text}`);
const results = fileURLToPath(new URL("../test-results/", import.meta.url));
mkdirSync(results, { recursive: true });

async function person(name) {
  const context = await browser.newContext({ permissions: ["camera", "microphone"], viewport: { width: 1100, height: 750 } });
  const page = await context.newPage();
  page.setDefaultTimeout(30_000);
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

try {
  const names = ["Asha", "Ben", "Cara", "Dev", "Esha"];
  const [asha, ben, cara, dev, esha] = await Promise.all(names.map(person));
  const others = [ben, cara, dev, esha];
  for (const other of others) await connect(asha, other);
  step("five people registered, four connected with the first");

  await asha.reload();
  await asha.getByRole("button", { name: "New group call" }).click();
  for (const name of names.slice(1)) await asha.getByRole("checkbox", { name }).check();
  await asha.getByRole("button", { name: "Call 4 people" }).click();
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
  await asha.screenshot({ path: `${results}group-main.png` });

  await asha.getByRole("button", { name: "All people" }).click();
  await shows(asha, 4, "all people");
  await asha.screenshot({ path: `${results}group-all.png` });
  await asha.getByRole("button", { name: "Back" }).click();
  step("the all people view shows four");

  await ben.getByRole("button", { name: "Mute", exact: true }).click();
  await asha.getByRole("button", { name: /^Ben.*muted/ }).waitFor();
  step("a mute is shown to the others");

  await asha.getByRole("button", { name: /speaking/ }).first().waitFor();
  step("somebody is shown as speaking");

  await esha.getByRole("button", { name: "Leave" }).click();
  await asha.getByText("Group call · 4 people").waitFor();
  await shows(asha, 3, "after one left");
  step("one left and the others go on");

  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Leave" }).click();
  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Create my invite code" }).waitFor();
  await asha.waitForTimeout(1500); // a late snapshot must not put anyone back
  for (const page of [asha, ben, cara, dev]) await page.getByRole("button", { name: "Leave" }).waitFor({ state: "hidden" });
  step("everybody left");

  await asha.getByRole("button", { name: "Call Ben" }).click();
  await ben.getByText("is calling you").waitFor();
  await ben.getByRole("button", { name: "Accept" }).click();
  await asha.getByRole("button", { name: "Add person" }).click();
  await asha.getByRole("checkbox", { name: "Cara" }).check();
  await asha.getByRole("button", { name: "Add", exact: true }).click();
  await cara.getByRole("button", { name: "Accept" }).click();
  for (const [i, page] of [asha, ben, cara].entries()) await shows(page, 2, `upgraded ${names[i]}`);
  step("a 1:1 call grew into a group of three");
  await cara.screenshot({ path: `${results}group-upgraded.png` });

  // Dev opens the host's link like anyone would, then presses Join.
  await asha.getByRole("button", { name: "Invite link" }).click();
  const link = await asha.getByTestId("invite-link").textContent();
  await asha.getByRole("button", { name: "Close" }).click();
  await dev.goto(link.replace(/^https?:\/\/[^/]+/, base));
  await dev.getByRole("button", { name: "Join", exact: true }).click();
  await asha.getByText("Group call · 4 people").waitFor();
  await shows(dev, 3, "joined by link");
  step("a person joins with the link");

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
}
