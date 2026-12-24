// End-to-end check of the unpacked extension in headless Chromium, against a mock daemon.
// Usage: node scripts/e2e.js   (env: CHROMIUM, E2E_TMP, DAEMON, FOCUS_HOST; see README.md)
//
// The harness never attaches a debugger to a test tab: it opens tabs and reads their URLs over the
// remote-debugging HTTP endpoints only, because a tab with a debugger attached is exempt from the
// block (see "Agent exemption" in README.md).

import { spawn, execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import zlib from "node:zlib";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import CDP from "chrome-remote-interface";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXTENSION_ID = "dahegffegkbgacmgnmpkbeblkmgkmgjl";
const HOST_NAME = "dev.brainage.focus_guard";
const PAGE_TITLE = "FocusGuard e2e page";
const MAPPED_HOSTS = ["x.com", "*.x.com", "www.youtube.com", "www.instagram.com"];

// YouTube allowlist: the pages the mock server serves for each video carry a player response of the
// real shape, and the service worker's own lookups are told apart by `sec-fetch-dest: empty`.
const ALLOWED_CHANNEL = "UCallowed-allowed_allow0";
const OTHER_CHANNEL = "UCother-other_other_oth0";
const ALLOWED_VIDEO = "Allowed0000";
const OTHER_VIDEO = "other000000";
const UNKNOWN_VIDEO = "aaaaaaaaaaa";
// The lookup of this video's page answers late, so the tab is seen blocked before it is let in.
const SLOW_VIDEO = "sLoWvIdEo_1";
const SLOW_LOOKUP_MS = 1500;
const VIDEO_CHANNELS = new Map([
  [ALLOWED_VIDEO, ALLOWED_CHANNEL],
  [SLOW_VIDEO, ALLOWED_CHANNEL],
  [OTHER_VIDEO, OTHER_CHANNEL]
]);

const BLOCK_DEADLINE_MS = 2000;
const POLL_MS = 40;
const DWELL_MS = 1500;
const SWEEP_WAIT_MS = 2500;
const LOAD_TIMEOUT_MS = 8000;
const STARTUP_TIMEOUT_MS = 20000;
const BREAK_LEAD_MS = 6000;
const HOUR_MS = 3_600_000;
const TLS_HANDSHAKE_BYTE = 0x16;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
function report(name, ok, detail) {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` - ${detail}` : ""}`);
}

const REAL = process.env.DAEMON === "real";
const HEADED = process.env.E2E_HEADED === "1";
if (REAL && !(process.env.FOCUS_BLOCKD && process.env.FOCUS_HOST)) {
  console.error(
    "DAEMON=real needs FOCUS_BLOCKD (focus_blockd.py) and FOCUS_HOST (focus_guard_host.py)."
  );
  process.exit(2);
}

const tmp = fs.mkdtempSync(path.join(process.env.E2E_TMP || os.tmpdir(), "focusguard-e2e-"));
const userDataDir = path.join(tmp, "profile");
const socketPath = path.join(tmp, "control.sock");
const headlessFile = path.join(tmp, "headless");
const youtubeFile = path.join(tmp, "youtube-channels.json");
fs.writeFileSync(youtubeFile, JSON.stringify([{ id: ALLOWED_CHANNEL, name: "Allowed Channel" }]));
fs.mkdirSync(path.join(userDataDir, "NativeMessagingHosts"), { recursive: true });

// ---- page server: one port speaking both http and https (HSTS-preloaded hosts upgrade to https)

const PAGE = `<!doctype html><meta charset="utf-8"><title>${PAGE_TITLE}</title>
<a id="go" href="#" data-push="/shorts/x">go</a>
<script>
  window.keyCount = 0;
  addEventListener("keydown", () => { window.keyCount += 1; });
  window.captureKeyCount = 0;
  addEventListener("keydown", () => { window.captureKeyCount += 1; }, true);
  function push(path) {
    fetch("/__pushed?t=" + Date.now(), { keepalive: true }).catch(() => {});
    history.pushState({}, "", path);
  }
  document.getElementById("go").addEventListener("click", (event) => {
    event.preventDefault();
    push(event.currentTarget.dataset.push);
  });
  const auto = new URLSearchParams(location.search).get("push");
  if (auto && !sessionStorage.getItem("pushed")) {
    sessionStorage.setItem("pushed", "1");
    setTimeout(() => push(auto), 300);
  }
</script>`;

const pushedAt = [];
const lookups = [];
function handler(request, response) {
  const url = new URL(request.url, "http://x");
  const channel = VIDEO_CHANNELS.get(url.searchParams.get("v"));
  if (url.pathname === "/watch" && request.headers["sec-fetch-dest"] === "empty") {
    lookups.push({ video: url.searchParams.get("v"), cookie: request.headers.cookie });
  }
  if (url.pathname === "/watch" && channel) {
    const details = { videoId: url.searchParams.get("v"), title: "A {talk}", channelId: channel };
    response.setHeader("content-type", "text/html");
    const isLookup = request.headers["sec-fetch-dest"] === "empty";
    setTimeout(
      () =>
        response.end(
          `${PAGE}<script>var ytInitialPlayerResponse = {"videoDetails":${JSON.stringify(details)}};</script>`
        ),
      isLookup && details.videoId === SLOW_VIDEO ? SLOW_LOOKUP_MS : 0
    );
    return;
  }
  if (request.url.startsWith("/__pushed")) {
    pushedAt.push(Number(new URL(request.url, "http://x").searchParams.get("t")));
    response.end("ok");
    return;
  }
  response.setHeader("content-type", "text/html");
  response.end(PAGE);
}

execFileSync(
  "openssl",
  ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=e2e", "-days", "1"].concat([
    "-keyout",
    path.join(tmp, "key.pem"),
    "-out",
    path.join(tmp, "cert.pem")
  ]),
  { stdio: "ignore" }
);
const httpServer = http.createServer(handler);
const httpsServer = https.createServer(
  {
    key: fs.readFileSync(path.join(tmp, "key.pem")),
    cert: fs.readFileSync(path.join(tmp, "cert.pem"))
  },
  handler
);
const sniffer = net.createServer((socket) => {
  socket.once("data", (first) => {
    socket.pause();
    socket.unshift(first);
    (first[0] === TLS_HANDSHAKE_BYTE ? httpsServer : httpServer).emit("connection", socket);
    process.nextTick(() => socket.resume());
  });
  socket.on("error", () => {});
});
await new Promise((resolve) => sniffer.listen(0, "127.0.0.1", resolve));
const pagePort = sniffer.address().port;

// ---- mock daemon and native host manifest

const REAL_BREAK_SECONDS = 6;
const REAL_GAP_SECONDS = 4;
const REAL_OVERRIDE_DELAY_SECONDS = 5;
let daemon;

// `schedule` only matters to the real daemon: its work window decides work or off.
async function startDaemon(schedule) {
  const [command, args, env] = REAL
    ? [
        process.env.FOCUS_PYTHON || "python3",
        [
          process.env.FOCUS_BLOCKD,
          "--workday-config",
          path.join(tmp, "workday.json"),
          "--state-dir",
          fs.mkdtempSync(path.join(tmp, "state-")),
          "--socket",
          socketPath,
          "--break-seconds",
          String(REAL_BREAK_SECONDS),
          "--gap-seconds",
          String(REAL_GAP_SECONDS),
          "--override-delay-seconds",
          String(REAL_OVERRIDE_DELAY_SECONDS),
          "--root-uid",
          String(process.getuid())
        ],
        process.env
      ]
    : ["python3", [path.join(ROOT, "scripts/mock-daemon.py"), socketPath], process.env];
  if (REAL) {
    fs.writeFileSync(path.join(tmp, "workday.json"), JSON.stringify(schedule));
  }
  fs.rmSync(socketPath, { force: true });
  daemon = spawn(command, args, { stdio: ["ignore", "ignore", "inherit"], env });
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (daemon.exitCode !== null) {
      throw new Error("the daemon exited");
    }
    try {
      await daemonCall({ cmd: "status" });
      return;
    } catch {
      await sleep(50);
    }
  }
  throw new Error("the daemon never answered");
}

function daemonCall(request) {
  return new Promise((resolve, reject) => {
    const connection = net.connect(socketPath);
    let buffer = "";
    connection.on("data", (chunk) => {
      buffer += chunk;
      if (buffer.includes("\n")) {
        connection.end();
        resolve(JSON.parse(buffer));
      }
    });
    connection.on("error", reject);
    connection.write(`${JSON.stringify(request)}\n`);
  });
}

let hostPath = path.join(ROOT, "scripts/mock-host.py");
if (REAL) {
  // The real host is not executable by itself; Chrome needs an executable path.
  hostPath = path.join(tmp, "host.sh");
  fs.writeFileSync(hostPath, `#!/bin/sh\nexec python3 "${process.env.FOCUS_HOST}" "$@"\n`, {
    mode: 0o755
  });
}
fs.writeFileSync(
  path.join(userDataDir, "NativeMessagingHosts", `${HOST_NAME}.json`),
  JSON.stringify({
    name: HOST_NAME,
    description: "FocusGuard e2e host",
    path: hostPath,
    type: "stdio",
    allowed_origins: [`chrome-extension://${EXTENSION_ID}/`]
  })
);

// ---- browser

const chromium = process.env.CHROMIUM || "chromium";
const rules = MAPPED_HOSTS.map((host) => `MAP ${host} 127.0.0.1:${pagePort}`).join(",");
const browser = spawn(
  HEADED ? "xvfb-run" : chromium,
  [
    ...(HEADED ? ["-a", chromium] : []),
    ...(HEADED ? ["--ozone-platform=x11"] : ["--headless=new"]),
    "--no-sandbox",
    "--no-first-run",
    "--no-default-browser-check",
    "--ignore-certificate-errors",
    `--user-data-dir=${userDataDir}`,
    "--remote-debugging-port=0",
    `--host-resolver-rules=${rules}`,
    `--load-extension=${ROOT},${path.join(ROOT, "scripts/e2e-relay")}`,
    "about:blank"
  ],
  {
    stdio: ["ignore", "ignore", fs.openSync(path.join(tmp, "chromium.log"), "w")],
    detached: true,
    env: {
      ...process.env,
      ...(HEADED ? { WAYLAND_DISPLAY: "", DISPLAY: "" } : {}),
      FOCUS_BLOCK_SOCKET: socketPath,
      FOCUS_SOCKET: socketPath,
      FOCUS_HEADLESS_FILE: headlessFile,
      FOCUS_YOUTUBE_CHANNELS_FILE: youtubeFile,
      XDG_CONFIG_HOME: path.join(tmp, "config"),
      XDG_CACHE_HOME: path.join(tmp, "cache")
    }
  }
);

async function cleanup() {
  try {
    process.kill(-browser.pid, "SIGTERM");
  } catch {
    // already gone
  }
  daemon?.kill("SIGTERM");
  sniffer.close();
  await sleep(500);
  fs.rmSync(tmp, { recursive: true, force: true });
}

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => cleanup().then(() => process.exit(130)));
}

let debugPort = 0;
async function devtools(pathname, init) {
  const response = await fetch(`http://127.0.0.1:${debugPort}${pathname}`, init);
  return response.json();
}

async function waitForBrowser() {
  const portFile = path.join(userDataDir, "DevToolsActivePort");
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (fs.existsSync(portFile)) {
      debugPort = Number(fs.readFileSync(portFile, "utf8").split("\n")[0]);
      break;
    }
    await sleep(100);
  }
  if (!debugPort) {
    throw new Error("Chromium did not open a debugging port");
  }
  while (Date.now() < deadline) {
    if (REAL) {
      guardWorker ??= await workerTarget((url) => url.includes(EXTENSION_ID)).catch(
        () => undefined
      );
      if (guardWorker && (await guardEval("chrome.storage.local.get('state')")).state) {
        return;
      }
    } else if ((await daemonCall({ cmd: "_stats" })).subscribers > 0) {
      return;
    }
    await sleep(100);
  }
  throw new Error("The extension never connected to the native host");
}

// ---- helpers

const blockedPrefix = `chrome-extension://${EXTENSION_ID}/src/blocked.html`;
const isBlockedPage = (url) => url.startsWith(blockedPrefix);
function hostAndPath(url) {
  try {
    const parsed = new URL(url);
    return parsed.host + parsed.pathname;
  } catch {
    return ""; // a tab that is mid-navigation reports an empty URL
  }
}

async function pageTabs() {
  return (await devtools("/json/list")).filter((target) => target.type === "page");
}
async function tabById(id) {
  return (await pageTabs()).find((tab) => tab.id === id);
}
async function openTab(url) {
  return devtools(`/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
}
// Closing the last tab would quit a headed browser, so one blank tab is kept.
async function closeAllTabs() {
  const keeper = await openTab("about:blank");
  for (const tab of await pageTabs()) {
    if (tab.id !== keeper.id) {
      await fetch(`http://127.0.0.1:${debugPort}/json/close/${tab.id}`).catch(() => {});
    }
  }
  await sleep(150);
}

// Milliseconds from `since` until predicate(tab) holds, or null after `timeout`.
async function until(id, predicate, timeout, since = Date.now()) {
  const deadline = since + timeout;
  let last;
  while (Date.now() < deadline) {
    last = await tabById(id);
    if (last && predicate(last)) {
      return Date.now() - since;
    }
    await sleep(POLL_MS);
  }
  console.log(`  gave up; last seen: ${last ? `${last.title} | ${last.url}` : "no such tab"}`);
  return null;
}

const onBlockedPage = (tab) => isBlockedPage(tab.url);
const onPage = (tab) => !isBlockedPage(tab.url) && tab.title === PAGE_TITLE;

function stateFor(phase, { phaseEnd, workEnd, nextBreakAt } = {}) {
  const now = Date.now();
  const defaults = {
    work: { phaseEnd: now + 4 * HOUR_MS, workEnd: now + 4 * HOUR_MS, nextBreakAt: now - 1000 },
    break: { phaseEnd: now + 5 * 60_000, workEnd: now + 4 * HOUR_MS, nextBreakAt: now + HOUR_MS },
    off: { phaseEnd: now + 8 * HOUR_MS, workEnd: null, nextBreakAt: null }
  }[phase];
  return {
    phase,
    reason: "e2e",
    overrideAt: null,
    ...defaults,
    ...(phaseEnd === undefined ? {} : { phaseEnd }),
    ...(workEnd === undefined ? {} : { workEnd }),
    ...(nextBreakAt === undefined ? {} : { nextBreakAt })
  };
}

// Returns once the extension's service worker has taken the new state, so a tab opened next is
// judged by it.
async function setState(phase, options) {
  const state = stateFor(phase, options);
  const { state: published } = await daemonCall({ cmd: "_set", state });
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const stored = await guardEval("chrome.storage.local.get('state')");
    if (stored.state?.seq === published.seq) {
      return state;
    }
    await sleep(POLL_MS);
  }
  throw new Error("the extension never stored the new state");
}

function setHeadless(value) {
  fs.writeFileSync(headlessFile, value ? "1" : "0");
}

// ---- extension service workers, driven over CDP (a service worker is not a tab, so this
// does not make any tab exempt)

async function workerTarget(matches) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const found = (await devtools("/json/list")).find(
      (target) => target.type === "service_worker" && matches(target.url)
    );
    if (found) {
      return found;
    }
    await sleep(100);
  }
  throw new Error("the expected extension service worker never appeared");
}

async function evalIn(target, expression) {
  const client = await CDP({ port: debugPort, target: target.webSocketDebuggerUrl });
  try {
    const { result, exceptionDetails } = await client.Runtime.evaluate({
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (exceptionDetails) {
      throw new Error(exceptionDetails.exception?.description || exceptionDetails.text);
    }
    return result.value;
  } finally {
    await client.close();
  }
}

let guardWorker;
let relayWorker;
const guardEval = (expression) => evalIn(guardWorker, expression);
const relayEval = (expression) => evalIn(relayWorker, expression);

// What FocusGuard's own getTargets() reports for the page with this DevTools target id.
async function debuggerView(tab) {
  const targets = await guardEval("chrome.debugger.getTargets()");
  return targets.find((target) => target.id === tab.id);
}

// Colour of the top-left pixel as seen by a screenshot (white page, dark shield).
async function topLeftPixel(tab) {
  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  try {
    const { data } = await client.Page.captureScreenshot({
      format: "png",
      clip: { x: 0, y: 0, width: 1, height: 1, scale: 1 }
    });
    const png = Buffer.from(data, "base64");
    const channels = png[25] === 6 ? 4 : 3;
    let offset = 8;
    const idat = [];
    while (offset < png.length) {
      const length = png.readUInt32BE(offset);
      if (png.toString("latin1", offset + 4, offset + 8) === "IDAT") {
        idat.push(png.subarray(offset + 8, offset + 8 + length));
      }
      offset += length + 12;
    }
    const raw = zlib.inflateSync(Buffer.concat(idat));
    return [...raw.subarray(1, 1 + channels)];
  } finally {
    await client.close();
  }
}

// Visibility state and the number of children of <html> (the shield adds one) as the page sees them.
async function pageView(tab) {
  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  try {
    const { result } = await client.Runtime.evaluate({
      expression: "[document.visibilityState, document.documentElement.children.length]",
      returnByValue: true
    });
    return result.value;
  } finally {
    await client.close();
  }
}

const isDark = (pixel) => pixel[0] < 64 && pixel[1] < 64 && pixel[2] < 64;

// Milliseconds until the shield's visibility matches `want` in a screenshot, or null.
async function untilShield(tab, want, timeout, since = Date.now()) {
  while (Date.now() < since + timeout) {
    if (isDark(await topLeftPixel(tab)) === want) {
      return Date.now() - since;
    }
    await sleep(POLL_MS);
  }
  return null;
}

// ---- tests

async function testSpaNavigation() {
  await setState("work");
  let started = Date.now();
  let tab = await openTab("http://www.youtube.com/?push=/shorts/x");
  let ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, started);
  report(
    "1 work: youtube.com tab with pushState to /shorts/x ends on blocked.html",
    ms !== null,
    `${ms} ms`
  );
  await closeAllTabs();

  await setState("break");
  const pushesBefore = pushedAt.length;
  tab = await openTab("http://www.instagram.com/?push=/reels/");
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (pushedAt.length === pushesBefore && Date.now() < deadline) {
    await sleep(POLL_MS);
  }
  await sleep(DWELL_MS);
  const now = await tabById(tab.id);
  report(
    "1c break: instagram.com page pushState to /reels/ stays open",
    loaded !== null &&
      pushedAt.length === pushesBefore + 1 &&
      !isBlockedPage(now.url) &&
      hostAndPath(now.url) === "www.instagram.com/reels/",
    `page loaded in ${loaded} ms, now on ${now.url}`
  );
  await closeAllTabs();
}

async function testStateFlip() {
  await setState("off");
  const tab = await openTab("http://x.com/");
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  await sleep(DWELL_MS);
  const stayed = (await tabById(tab.id))?.title === PAGE_TITLE;
  report("2a off: x.com stays open", loaded !== null && stayed, `loaded in ${loaded} ms`);

  const started = Date.now();
  await setState("work");
  const ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, started);
  report("2b off -> work: the already open x.com tab is redirected", ms !== null, `${ms} ms`);

  const restoredAt = Date.now();
  await setState("off");
  const back = await until(
    tab.id,
    (t) => !isBlockedPage(t.url) && hostAndPath(t.url) === "x.com/",
    BLOCK_DEADLINE_MS,
    restoredAt
  );
  report("5 work -> off: the blocked tab returns to its original URL", back !== null, `${back} ms`);
  await closeAllTabs();
}

async function testBreakRules() {
  await setState("break");
  const open = [
    ["http://x.com/", "x.com/"],
    ["http://www.instagram.com/reel/abc", "www.instagram.com/reel/abc"],
    ["http://www.instagram.com/p/abc", "www.instagram.com/p/abc"],
    ["http://www.instagram.com/reels/", "www.instagram.com/reels/"],
    ["http://www.instagram.com/explore/", "www.instagram.com/explore/"],
    ["http://www.youtube.com/", "www.youtube.com/"],
    ["http://www.youtube.com/shorts/abc", "www.youtube.com/shorts/abc"]
  ];
  for (const [url, expected] of open) {
    const tab = await openTab(url);
    const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
    await sleep(DWELL_MS / 3);
    const now = await tabById(tab.id);
    const ok = loaded !== null && !isBlockedPage(now.url) && hostAndPath(now.url) === expected;
    report(`3 break: ${url} loads`, ok, `${loaded} ms`);
  }
  await closeAllTabs();
}

async function testBreakEnd(label, pushWorkAtEnd) {
  const phaseEnd = Date.now() + BREAK_LEAD_MS;
  const workEnd = Date.now() + 4 * HOUR_MS;
  await setState("break", { phaseEnd, workEnd });
  const tab = await openTab("http://x.com/");
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  await sleep(Math.max(0, phaseEnd - Date.now()));
  if (pushWorkAtEnd) {
    await setState("work", { workEnd, nextBreakAt: workEnd });
  }
  const ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, phaseEnd);
  report(
    `4 ${label}: x.com tab is redirected after the break's phaseEnd`,
    loaded !== null && ms !== null,
    `${ms} ms`
  );
  await closeAllTabs();
}

async function testHeadless() {
  setHeadless(true);
  await setState("work");
  const tab = await openTab("http://x.com/");
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  await sleep(DWELL_MS);
  const stayed = (await tabById(tab.id))?.title === PAGE_TITLE;
  report(
    "6a host reports headless: x.com stays open in work",
    loaded !== null && stayed,
    `loaded in ${loaded} ms`
  );

  const started = Date.now();
  setHeadless(false);
  await setState("work");
  const ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, started);
  report("6b host reports headless=false again: the tab is redirected", ms !== null, `${ms} ms`);
  await closeAllTabs();
}

async function testAgentExemption() {
  await setState("work");
  let tab = await openTab("http://x.com/");
  const blocked = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS);
  report("7a work: an unattached x.com tab is blocked", blocked !== null, `${blocked} ms`);
  const blockedTabId = (await debuggerView(tab)).tabId;
  try {
    await relayEval(`relay.attach(${blockedTabId})`);
    report("7b the relay stand-in cannot attach to blocked.html", false, "attach succeeded");
  } catch (error) {
    report("7b the relay stand-in cannot attach to blocked.html", true, error.message);
  }
  await closeAllTabs();

  // The relay attaches to a tab that is already open on x.com (phase off), then work starts.
  await setState("off");
  tab = await openTab("http://x.com/");
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  const tabId = (await debuggerView(tab)).tabId;
  await relayEval(`relay.attach(${tabId})`);
  console.log(
    `FACT (i) getTargets after another extension attached chrome.debugger: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  await relayEval(`relay.group([${tabId}])`);
  console.log(
    `FACT (i) after the relay stand-in also put the tab in a tab group: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );

  const workAt = Date.now();
  await setState("work");
  const shielded = await untilShield(tab, true, BLOCK_DEADLINE_MS, workAt);
  await sleep(DWELL_MS);
  const stayed = onPage(await tabById(tab.id));
  report(
    "7c off -> work: the attached x.com tab stays open and shows the shield",
    shielded !== null && stayed,
    `shield after ${shielded} ms`
  );

  const breakAt = Date.now();
  await setState("break");
  const lifted = await untilShield(tab, false, BLOCK_DEADLINE_MS, breakAt);
  report("7d work -> break: the shield comes off the x.com tab", lifted !== null, `${lifted} ms`);

  const backAt = Date.now();
  await setState("work");
  const back = await untilShield(tab, true, BLOCK_DEADLINE_MS, backAt);
  report("7e break -> work: the shield returns on the attached tab", back !== null, `${back} ms`);

  const detachedAt = Date.now();
  await relayEval(`relay.detach(${tabId})`);
  const reblocked = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, detachedAt);
  console.log(
    `FACT (i) getTargets after the relay detached: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  report(
    "7f relay detaches: the tab is redirected to blocked.html",
    reblocked !== null,
    `${reblocked} ms`
  );
  await closeAllTabs();

  tab = await openTab("http://x.com/");
  await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS);
  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  await client.Page.enable();
  const attachedAt = Date.now();
  const restored = await until(tab.id, onPage, BLOCK_DEADLINE_MS, attachedAt);
  report(
    "7g a CDP client attaches to blocked.html: the tab is restored to x.com",
    restored !== null,
    `${restored} ms`
  );
  const closedAt = Date.now();
  await client.close();
  const again = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, closedAt);
  report("7h the CDP client disconnects: the tab is blocked again", again !== null, `${again} ms`);
  await closeAllTabs();
}

const pick = (target) =>
  target && { tabId: target.tabId, attached: target.attached, type: target.type };

async function testExternalCdp() {
  await setState("off");
  const tab = await openTab("http://x.com/");
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  console.log(`FACT (ii) before any client: ${JSON.stringify(pick(await debuggerView(tab)))}`);

  const pageClient = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  console.log(
    `FACT (ii) page websocket connected, no command sent: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  await pageClient.Page.enable();
  console.log(
    `FACT (ii) after Page.enable on that websocket (what DevTools does): ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  await pageClient.close();
  await sleep(200);
  console.log(
    `FACT (ii) after that client disconnected: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );

  const browserClient = await CDP({
    port: debugPort,
    target: (await devtools("/json/version")).webSocketDebuggerUrl
  });
  const { sessionId } = await browserClient.Target.attachToTarget({
    targetId: tab.id,
    flatten: true
  });
  console.log(
    `FACT (ii) Target.attachToTarget on the browser websocket: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  await browserClient.Target.detachFromTarget({ sessionId });
  await sleep(200);
  console.log(
    `FACT (ii) after Target.detachFromTarget: ${JSON.stringify(pick(await debuggerView(tab)))}`
  );
  await browserClient.close();

  await setState("work");
  const blocked = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS);
  report(
    "8a work: a tab no client is attached to is blocked after the clients left",
    blocked !== null,
    `${blocked} ms`
  );
  await closeAllTabs();
}

async function testPushStateInPlace() {
  await setState("work");
  const pushesBefore = pushedAt.length;
  const started = Date.now();
  const tab = await openTab(pushingVideoUrl);
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS, started);
  const pushed = await until(tab.id, onBlockedPage, LOAD_TIMEOUT_MS, started);
  const pushTime = pushedAt[pushesBefore];
  const sinceUserAction =
    pushed === null || pushTime === undefined ? null : started + pushed - pushTime;
  report(
    "1b work: an allowed video page with pushState to /shorts/x is blocked in place",
    loaded !== null && sinceUserAction !== null && sinceUserAction <= BLOCK_DEADLINE_MS,
    `page loaded in ${loaded} ms, blocked ${sinceUserAction} ms after the pushState`
  );
  await closeAllTabs();
}

// chrome.tabs.goBack returned "Cannot find a next page in history." in headless Chromium for a tab
// whose history did have a back entry, so this walks the session history over CDP instead.
async function testBackButton() {
  await setState("work");
  const pushesBefore = pushedAt.length;
  const tab = await openTab(pushingVideoUrl);
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  const blocked = await until(tab.id, onBlockedPage, LOAD_TIMEOUT_MS);

  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  let entries;
  try {
    const history = await client.Page.getNavigationHistory();
    entries = history.entries.map((entry) => entry.url);
    await client.Page.navigateToHistoryEntry({
      entryId: history.entries[history.currentIndex - 1].id
    });
  } finally {
    await client.close();
  }
  const landed = await until(
    tab.id,
    (t) => hostAndPath(t.url) === "www.youtube.com/watch" && t.title === PAGE_TITLE,
    LOAD_TIMEOUT_MS
  );
  await sleep(DWELL_MS);
  const final = await tabById(tab.id);
  report(
    "9a the block replaces the history entry: [page, blocked.html], not [page, /shorts/x, blocked.html]",
    blocked !== null && entries.length === 2 && isBlockedPage(entries[1]),
    `entries: ${entries.map((url) => url.slice(0, 60)).join(" | ")}`
  );
  report(
    "9b Back from blocked.html reaches the page before the pushState and stays there",
    landed !== null && !isBlockedPage(final.url) && pushedAt.length === pushesBefore + 1,
    `landed after ${landed} ms on ${final.url}`
  );
  await closeAllTabs();
}

async function testShieldVisibility() {
  await setState("off");
  const tab = await openTab("http://x.com/");
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  const tabId = (await debuggerView(tab)).tabId;
  await relayEval(`relay.attach(${tabId})`);
  await setState("work");
  await untilShield(tab, true, BLOCK_DEADLINE_MS);
  const [visible, withShield] = await pageView(tab);

  const other = await openTab(`http://127.0.0.1:${pagePort}/`);
  await until(other.id, onPage, LOAD_TIMEOUT_MS);
  let hidden = await pageView(tab);
  for (
    const deadline = Date.now() + BLOCK_DEADLINE_MS;
    hidden[0] !== "hidden" && Date.now() < deadline;
  ) {
    await sleep(POLL_MS);
    hidden = await pageView(tab);
  }
  report(
    "10a the shield is removed while the exempt tab is hidden",
    visible === "visible" && hidden[0] === "hidden" && hidden[1] === withShield - 1,
    `${visible} with ${withShield} children of <html>, then ${hidden[0]} with ${hidden[1]}`
  );

  await fetch(`http://127.0.0.1:${debugPort}/json/activate/${tab.id}`);
  const shownAt = Date.now();
  const shown = await untilShield(tab, true, BLOCK_DEADLINE_MS, shownAt);
  report(
    "10b the shield returns when the exempt tab is shown again",
    shown !== null,
    `${shown} ms`
  );
  await relayEval(`relay.detach(${tabId})`);
  await closeAllTabs();
}

// ---- checks against the real daemon and host (DAEMON=real)

const ALL_DAY = {
  start: "00:00",
  end: "23:59",
  weekdays: [0, 1, 2, 3, 4, 5, 6],
  timeZone: "UTC"
};

async function untilPhase(phase, timeout = LOAD_TIMEOUT_MS) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const { state } = await guardEval("chrome.storage.local.get('state')");
    if (state?.phase === phase) {
      return state;
    }
    await sleep(POLL_MS);
  }
  throw new Error(`the extension never reached phase ${phase}`);
}

async function testReal() {
  await untilPhase("work");
  let state;
  let started = Date.now();
  let tab = await openTab("http://www.youtube.com/?push=/shorts/x");
  let ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, started);
  report(
    "R1 real work: youtube.com with pushState to /shorts/x ends on blocked.html",
    ms !== null,
    `${ms} ms`
  );
  await closeAllTabs();

  const reply = await daemonCall({ cmd: "break" });
  state = await untilPhase("break");
  report(
    "R2a real break request is accepted",
    reply.ok === true,
    JSON.stringify(reply).slice(0, 120)
  );
  for (const [url, expected] of [
    ["http://x.com/", "x.com/"],
    ["http://www.instagram.com/reel/abc", "www.instagram.com/reel/abc"],
    ["http://www.instagram.com/p/abc", "www.instagram.com/p/abc"],
    ["http://www.instagram.com/reels/", "www.instagram.com/reels/"],
    ["http://www.instagram.com/explore/", "www.instagram.com/explore/"],
    ["http://www.youtube.com/", "www.youtube.com/"]
  ]) {
    const opened = await openTab(url);
    const loaded = await until(opened.id, onPage, LOAD_TIMEOUT_MS);
    report(
      `R2b real break: ${url} loads`,
      loaded !== null && hostAndPath((await tabById(opened.id)).url) === expected,
      `${loaded} ms`
    );
  }
  await closeAllTabs();
  tab = await openTab("http://x.com/");
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  ms = await until(
    tab.id,
    onBlockedPage,
    REAL_BREAK_SECONDS * 1000 + BLOCK_DEADLINE_MS,
    state.phaseEnd - REAL_BREAK_SECONDS * 1000
  );
  const after = ms === null ? null : ms - REAL_BREAK_SECONDS * 1000;
  report(
    "R4 real: the x.com tab is redirected after the break's phaseEnd (daemon push)",
    after !== null && after <= BLOCK_DEADLINE_MS,
    `${after} ms after phaseEnd`
  );

  const overrideAt = Date.now();
  const overrideReply = await daemonCall({ cmd: "override" });
  await untilPhase("override", REAL_OVERRIDE_DELAY_SECONDS * 1000 + LOAD_TIMEOUT_MS);
  const opened = await until(tab.id, onPage, BLOCK_DEADLINE_MS, Date.now());
  report(
    "R5a real override: the blocked tab returns to x.com once the phase is override",
    overrideReply.ok === true && opened !== null,
    `${opened} ms after the extension saw the phase; override requested ${Date.now() - overrideAt} ms ago`
  );
  await closeAllTabs();

  // Phase off: a work window that is not today.
  tab = await openTab("http://x.com/");
  await sleep(0);
  daemon.kill("SIGTERM");
  await sleep(500);
  await daemonCall({ cmd: "status" }).then(
    () => report("R5b real daemon stopped", false),
    () => {}
  );
  const dayOffset = (new Date().getUTCDay() + 6) % 7;
  await startDaemon({ ...ALL_DAY, weekdays: [(dayOffset + 1) % 7] });
  const restartedAt = Date.now();
  await untilPhase("off", LOAD_TIMEOUT_MS);
  const lifted = await until(tab.id, onPage, BLOCK_DEADLINE_MS, restartedAt);
  report(
    "R5c real phase off after a daemon restart (host reconnects): x.com tab is open",
    lifted !== null,
    `${lifted} ms after the new daemon answered`
  );
  await closeAllTabs();
}

async function testRealHeadless() {
  await untilPhase("work");
  const tab = await openTab("http://x.com/");
  const loaded = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  await sleep(DWELL_MS);
  const stayed = (await tabById(tab.id))?.title === PAGE_TITLE;
  report(
    "R6 real host in a headless Chromium (headless: true): x.com stays open in work",
    loaded !== null && stayed,
    `loaded in ${loaded} ms`
  );
  await closeAllTabs();
}

async function pageEval(tab, expression, userGesture = false) {
  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  try {
    const { result } = await client.Runtime.evaluate({
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture
    });
    return result.value;
  } finally {
    await client.close();
  }
}

async function pressSpace(tab) {
  const client = await CDP({ port: debugPort, target: tab.webSocketDebuggerUrl });
  try {
    const key = { key: " ", code: "Space", text: " ", windowsVirtualKeyCode: 32 };
    await client.Input.dispatchKeyEvent({ type: "keyDown", ...key });
    await client.Input.dispatchKeyEvent({ type: "keyUp", ...key });
  } finally {
    await client.close();
  }
}

async function untilPage(tab, expression, want, timeout, since = Date.now()) {
  while (Date.now() < since + timeout) {
    if ((await pageEval(tab, expression)) === want) {
      return Date.now() - since;
    }
    await sleep(POLL_MS);
  }
  return null;
}

const FULLSCREEN_ACTIVE = "document.fullscreenElement !== null";

async function testShieldInput() {
  await setState("off");
  const tab = await openTab("http://x.com/");
  await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  const tabId = (await debuggerView(tab)).tabId;
  await relayEval(`relay.attach(${tabId})`);

  const entered = await pageEval(
    tab,
    "document.documentElement.requestFullscreen().then(() => true, () => false)",
    true
  );
  report(
    "11a off: the attached x.com tab can enter fullscreen (precondition)",
    entered === true && (await pageEval(tab, FULLSCREEN_ACTIVE)) === true
  );
  const workAt = Date.now();
  await setState("work");
  const exited = await untilPage(tab, FULLSCREEN_ACTIVE, false, BLOCK_DEADLINE_MS, workAt);
  report(
    "11b off -> work: the fullscreen tab is taken out of fullscreen",
    exited !== null,
    `${exited} ms`
  );

  await pageEval(
    tab,
    "document.documentElement.requestFullscreen().then(() => true, () => false)",
    true
  );
  const again = await untilPage(tab, FULLSCREEN_ACTIVE, false, BLOCK_DEADLINE_MS);
  report(
    "11c work: fullscreen entered while the shield is on is exited again",
    again !== null,
    `${again} ms`
  );

  await pressSpace(tab);
  await sleep(200);
  const swallowed = await pageEval(tab, "[window.keyCount, window.captureKeyCount]");
  report(
    "11d work: keys are swallowed while the shield is on, including for a window capture listener the page added before work started",
    swallowed[0] === 0 && swallowed[1] === 0,
    `page saw ${swallowed[0]} bubble and ${swallowed[1]} capture keydown`
  );

  await setState("break");
  await untilShield(tab, false, BLOCK_DEADLINE_MS);
  await pressSpace(tab);
  await sleep(200);
  const delivered = await pageEval(tab, "[window.keyCount, window.captureKeyCount]");
  report(
    "11e break: keys reach the page again once the shield is off",
    delivered[0] === 1 && delivered[1] === 1,
    `page saw ${delivered[0]} bubble and ${delivered[1]} capture keydown`
  );
  await relayEval(`relay.detach(${tabId})`);
  await closeAllTabs();
}

async function testStaleState() {
  await setState("work");
  const { state: current } = await daemonCall({ cmd: "status" });
  const tab = await openTab("http://x.com/");
  await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS);

  await daemonCall({ cmd: "_set", state: { ...stateFor("off"), _seq: current.seq - 5 } });
  await sleep(DWELL_MS / 2);
  const { state: stored } = await guardEval("chrome.storage.local.get('state')");
  const stillBlocked = isBlockedPage((await tabById(tab.id)).url);
  report(
    "12a a pushed state with a lower seq is ignored (stale reply)",
    stored.phase === "work" && stored.seq === current.seq && stillBlocked,
    `stored phase ${stored.phase}, seq ${stored.seq}; the tab is ${stillBlocked ? "still blocked" : "open"}`
  );

  const startedAt = Date.now();
  await daemonCall({ cmd: "_set", state: { ...stateFor("off"), _seq: current.seq + 10 } });
  const lifted = await until(tab.id, onPage, BLOCK_DEADLINE_MS, startedAt);
  report("12b a state with a higher seq is applied", lifted !== null, `${lifted} ms`);
  await closeAllTabs();
}

// Holds the debugger lookup so the state can change while a redirect decision is in flight.
async function testStateChangeDuringRedirect() {
  await setState("work");
  const DELAY_MS = 1500;
  await guardEval(`{
    globalThis.origGetTargets ??= chrome.debugger.getTargets.bind(chrome.debugger);
    chrome.debugger.getTargets = async () => {
      await new Promise((resolve) => setTimeout(resolve, ${DELAY_MS}));
      return globalThis.origGetTargets();
    };
  }`);
  try {
    const held = await guardEval(
      "(async () => { const t = Date.now(); await chrome.debugger.getTargets(); return Date.now() - t; })()"
    );
    report("13a the debugger lookup is held for the test", held >= DELAY_MS, `${held} ms`);
    const tab = await openTab("http://x.com/");
    await sleep(DELAY_MS / 5);
    await setState("off");
    await sleep(DELAY_MS * 2);
    const now = await tabById(tab.id);
    report(
      "13 work -> off while the redirect's debugger lookup is in flight: the tab stays open",
      onPage(now),
      `tab shows ${now.url.slice(0, 70)}`
    );
  } finally {
    await guardEval("chrome.debugger.getTargets = globalThis.origGetTargets");
  }
  await closeAllTabs();
}

// The tab lands on blocked.html while the phase does not block its original URL, as when a
// replacement held up in a busy renderer arrives after the off sweeps. No sweep is pending.
async function testLateBlockedPage() {
  await setState("off");
  await sleep(SWEEP_WAIT_MS);
  const started = Date.now();
  const tab = await openTab(`${blockedPrefix}?u=${encodeURIComponent("http://x.com/")}`);
  const back = await until(
    tab.id,
    (t) => !isBlockedPage(t.url) && hostAndPath(t.url) === "x.com/",
    BLOCK_DEADLINE_MS,
    started
  );
  report(
    "14a off: a tab that lands on blocked.html for x.com goes back to x.com",
    back !== null,
    `${back} ms`
  );
  await closeAllTabs();

  await setState("work");
  const stays = await openTab(`${blockedPrefix}?u=${encodeURIComponent("http://x.com/")}`);
  await sleep(DWELL_MS);
  report(
    "14b work: a tab on blocked.html for x.com stays there",
    isBlockedPage((await tabById(stays.id)).url)
  );
  await closeAllTabs();
}

// ---- YouTube allowlist: a video of a listed channel opens once its page has named the channel

async function storedChannels() {
  return (await guardEval("chrome.storage.local.get('youtubeChannels')")).youtubeChannels ?? [];
}

async function untilChannels(want) {
  const deadline = Date.now() + LOAD_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if ((await storedChannels()).length === want) {
      return true;
    }
    await sleep(POLL_MS);
  }
  return false;
}

const watchUrl = (video) => `http://www.youtube.com/watch?v=${video}`;
const pushingVideoUrl = `${watchUrl(ALLOWED_VIDEO)}&push=/shorts/x`;

async function staysBlocked(url) {
  const tab = await openTab(url);
  const started = Date.now();
  const ms = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, started);
  await sleep(DWELL_MS);
  return ms !== null && isBlockedPage((await tabById(tab.id)).url);
}

async function testYoutubeAllowlist() {
  report("Y0 the host's channel list reaches the extension", await untilChannels(1));
  await setState("work");
  await closeAllTabs();

  const started = Date.now();
  let tab = await openTab(watchUrl(ALLOWED_VIDEO));
  let ms = await until(tab.id, onPage, LOAD_TIMEOUT_MS, started);
  await sleep(DWELL_MS);
  const stayed = !isBlockedPage((await tabById(tab.id)).url);
  report(
    "Y1 work: a video of a listed channel opens once its channel is known, and stays open",
    ms !== null && stayed,
    `${ms} ms`
  );
  report(
    "Y1b the lookup was one cookie-less fetch of the watch page",
    lookups.length === 1 && lookups[0].video === ALLOWED_VIDEO && lookups[0].cookie === undefined,
    JSON.stringify(lookups)
  );
  await closeAllTabs();

  const slowStart = Date.now();
  tab = await openTab(watchUrl(SLOW_VIDEO));
  const blockedFirst = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS, slowStart);
  const letIn = await until(tab.id, onPage, LOAD_TIMEOUT_MS, slowStart);
  report(
    "Y1c work: while the channel is unknown the video is blocked, then it opens",
    blockedFirst !== null && letIn !== null && letIn >= SLOW_LOOKUP_MS,
    `blocked after ${blockedFirst} ms, open after ${letIn} ms`
  );
  await closeAllTabs();

  report("Y2 work: another channel's video is blocked", await staysBlocked(watchUrl(OTHER_VIDEO)));
  report(
    "Y3 work: a video whose page names no channel is blocked",
    await staysBlocked(watchUrl(UNKNOWN_VIDEO))
  );
  report(
    "Y4 work: Shorts of the listed channel's video id are blocked",
    await staysBlocked(`http://www.youtube.com/shorts/${ALLOWED_VIDEO}`)
  );
  report(
    "Y5 work: the YouTube home page is blocked",
    await staysBlocked("http://www.youtube.com/")
  );
  report(
    "Y6 work: a tab on /embed/ of the listed channel's video is blocked",
    await staysBlocked(`http://www.youtube.com/embed/${ALLOWED_VIDEO}`)
  );
  report(
    "Y6b work: the listed channel's own page is blocked",
    await staysBlocked(`http://www.youtube.com/channel/${ALLOWED_CHANNEL}`)
  );
  await closeAllTabs();

  await setState("break");
  const lookupsBefore = lookups.length;
  tab = await openTab(watchUrl(ALLOWED_VIDEO));
  ms = await until(tab.id, onPage, LOAD_TIMEOUT_MS);
  report(
    "Y7 break: the listed channel's video opens without a new lookup",
    ms !== null && lookups.slice(lookupsBefore).every((lookup) => lookup.video !== ALLOWED_VIDEO),
    `${ms} ms`
  );
  tab = await openTab("http://www.youtube.com/");
  report(
    "Y8 break: the YouTube home page opens",
    (await until(tab.id, onPage, LOAD_TIMEOUT_MS)) !== null
  );
  await setState("work");
  tab = await openTab(watchUrl(ALLOWED_VIDEO));
  report(
    "Y9 work: the listed channel's video opens before its channel leaves the list",
    (await until(tab.id, onPage, LOAD_TIMEOUT_MS)) !== null
  );

  fs.writeFileSync(youtubeFile, "[]");
  const emptied = await untilChannels(0);
  const gone = await until(tab.id, onBlockedPage, BLOCK_DEADLINE_MS + SWEEP_WAIT_MS);
  report(
    "Y9 an open video is blocked when its channel leaves the list",
    emptied && gone !== null,
    `${gone} ms`
  );
  fs.writeFileSync(youtubeFile, JSON.stringify([{ id: ALLOWED_CHANNEL, name: "Allowed Channel" }]));
  await untilChannels(1);
  await closeAllTabs();
}

let failed = false;
try {
  await startDaemon(ALL_DAY);
  await waitForBrowser();
  console.log(
    `extension connected; Chromium debugging port ${debugPort}, page server port ${pagePort}`
  );
  setHeadless(false);
  guardWorker ??= await workerTarget((url) => url.includes(EXTENSION_ID));
  if (REAL) {
    await (HEADED ? testReal() : testRealHeadless());
    throw new Error("done");
  }
  await testSpaNavigation();
  await testStateFlip();
  await testBreakRules();
  await testBreakEnd("phase work pushed at phaseEnd", true);
  await testBreakEnd("daemon silent, service worker timer only", false);
  await testHeadless();
  relayWorker = await workerTarget((url) => url.endsWith("/sw.js") && !url.endsWith("/src/sw.js"));
  await testAgentExemption();
  await testExternalCdp();
  await testShieldVisibility();
  await testShieldInput();
  await testStaleState();
  await testStateChangeDuringRedirect();
  await testLateBlockedPage();
  await testYoutubeAllowlist();
  await testPushStateInPlace();
  await testBackButton();
} catch (error) {
  if (error.message !== "done") {
    console.error(error);
    failed = true;
  }
} finally {
  await cleanup();
}

const passed = results.filter(Boolean).length;
console.log(`${passed}/${results.length} checks passed`);
process.exit(failed || passed !== results.length ? 1 : 0);
