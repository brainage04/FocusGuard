import {
  PHASE_WORK,
  acceptState,
  effectivePhase,
  nextBoundary,
  parseWebUrl,
  verdict
} from "./rules.js";
import { MSG_BLOCKED_LOADED, MSG_BREAK, STATE_KEY, originalUrlFromQuery } from "./view.js";
import { channelOfWatchPage, cleanChannels, trimResolved, videoOf, watchUrl } from "./youtube.js";

const HOST_NAME = "dev.brainage.focus_guard";
const RECONNECT_MS = 1000;
const SWEEP_MS = 1000;
const HOST_REPLY_TIMEOUT_MS = 5000;
const BOUNDARY_SLACK_MS = 25;
const MAX_TIMER_MS = 2_000_000_000;
const REDIRECT_DEDUPE_MS = 750;
const REDIRECT_ESCALATE_MS = 3000;
const KEEPALIVE_ALARM = "keepalive";
const KEEPALIVE_PERIOD_MINUTES = 0.5;
const MSG_SHIELD_QUERY = "shield?";
const MSG_SHIELD = "shield";
const MSG_REPLACE = "replace";
const MSG_YOUTUBE = "youtube";
const YOUTUBE_KEY = "youtubeChannels";
const RESOLVED_KEY = "youtubeResolved";
const LOOKUP_TIMEOUT_MS = 10_000;
const LOOKUP_RETRY_MS = 30_000;
const MAX_RESOLVED = 500;

const BLOCKED_PAGE = chrome.runtime.getURL("src/blocked.html");

let state = null;
let headless = false;
let freshConnection = true;
let port = null;
let nextRequestId = 1;
let boundaryTimer;
let sweepQueue = Promise.resolve();
const pendingRequests = new Map();
const lastRedirect = new Map();
// The allowed channels (from the native host) and the channel found for each video that was looked
// up, kept in storage so a restarted worker does not block a video that plays.
const youtube = { channels: new Set(), resolved: new Map() };
let youtubeChannels = [];
// video ID -> { pending } or { failedAt }; a failed lookup is tried again after LOOKUP_RETRY_MS.
const lookups = new Map();

const ready = chrome.storage.local.get([STATE_KEY, YOUTUBE_KEY, RESOLVED_KEY]).then((stored) => {
  state = stored[STATE_KEY] ?? null;
  setYoutubeChannels(stored[YOUTUBE_KEY]);
  for (const entry of Array.isArray(stored[RESOLVED_KEY]) ? stored[RESOLVED_KEY] : []) {
    if (Array.isArray(entry) && typeof entry[0] === "string" && typeof entry[1] === "string") {
      youtube.resolved.set(entry[0], entry[1]);
    }
  }
});

function currentPhase() {
  return effectivePhase(state, Date.now());
}

function setYoutubeChannels(values) {
  youtubeChannels = cleanChannels(values);
  youtube.channels = new Set(youtubeChannels.map((channel) => channel.id));
}

function rememberChannel(video, channel) {
  youtube.resolved.delete(video);
  youtube.resolved.set(video, channel);
  trimResolved(youtube.resolved, youtube.channels, MAX_RESOLVED, video);
  chrome.storage.local.set({ [RESOLVED_KEY]: [...youtube.resolved] });
}

async function fetchChannel(video) {
  const response = await fetch(watchUrl(video), {
    credentials: "omit",
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS)
  });
  const channel = response.ok ? channelOfWatchPage(await response.text(), video) : null;
  if (!channel) {
    throw new Error("no channel in the page");
  }
  return channel;
}

// A video is blocked until its channel is known. The watch page's own HTML says which channel it
// is (`videoDetails.channelId`), so it is read once, without cookies, and kept; when it names an
// allowed channel the tabs are swept again.
function lookUpChannel(url) {
  const video = videoOf(parseWebUrl(url));
  if (!video || youtube.channels.size === 0) {
    return;
  }
  const last = lookups.get(video);
  const retryable = last?.failedAt !== undefined && Date.now() - last.failedAt >= LOOKUP_RETRY_MS;
  if (youtube.resolved.has(video) || (last && !retryable)) {
    return;
  }
  lookups.set(video, { pending: true });
  fetchChannel(video)
    .then((channel) => {
      lookups.delete(video);
      rememberChannel(video, channel);
      if (youtube.channels.has(channel)) {
        sweep();
      }
    })
    .catch(() => lookups.set(video, { failedAt: Date.now() }));
}

// Agents' own headless browser is never blocked.
function isBlocked(url) {
  if (headless || !url) {
    return false;
  }
  const { blocked } = verdict(url, currentPhase(), youtube);
  if (blocked) {
    lookUpChannel(url);
  }
  return blocked;
}

function isBlockingPhase() {
  return !headless && currentPhase() === PHASE_WORK;
}

async function attachedTabIds() {
  const targets = await chrome.debugger.getTargets();
  return new Set(
    targets
      .filter((target) => target.attached && typeof target.tabId === "number")
      .map((t) => t.tabId)
  );
}

function blockedPageUrl(original) {
  return `${BLOCKED_PAGE}?u=${encodeURIComponent(original)}`;
}

// A committed document is replaced from inside the page, so the Back button does not return to
// it; only a content script can replace a history entry. If the same tab is redirected again
// shortly after, the page did not obey and the tab is navigated instead.
async function redirect(tabId, original, committed) {
  const last = lastRedirect.get(tabId);
  const now = Date.now();
  const repeat = last?.url === original && now - last.at < REDIRECT_ESCALATE_MS;
  if (repeat && now - last.at < REDIRECT_DEDUPE_MS) {
    return;
  }
  const viaPage = committed && !(repeat && last.viaPage);
  lastRedirect.set(tabId, { url: original, at: now, viaPage });

  const target = blockedPageUrl(original);
  if (viaPage) {
    try {
      await chrome.tabs.sendMessage(tabId, { type: MSG_REPLACE, url: target }, { frameId: 0 });
      return;
    } catch {
      // No content script in this document yet: navigate instead.
    }
  }
  if (!isBlocked(original)) {
    return;
  }
  try {
    await chrome.tabs.update(tabId, { url: target });
  } catch {
    // The tab was closed.
  }
}

// A tab that lands on blocked.html late (a busy renderer delivering a replacement after the state
// changed) is sent back when its original URL is no longer blocked for it.
async function restoreIfUnblocked(tabId, url) {
  await ready;
  const original = originalUrlFromQuery(new URL(url).search);
  if (!original) {
    return;
  }
  const exempt = isBlocked(original) ? (await attachedTabIds()).has(tabId) : true;
  if (isBlocked(original) && !exempt) {
    return;
  }
  await chrome.tabs.update(tabId, { url: original }).catch(() => {});
}

async function checkTab(tabId, url, committed = false) {
  if (tabId < 0 || !url) {
    return;
  }
  if (url.startsWith(BLOCKED_PAGE)) {
    await restoreIfUnblocked(tabId, url);
    return;
  }
  await ready;
  if (!isBlocked(url)) {
    return;
  }
  const exempt = (await attachedTabIds()).has(tabId);
  // The awaits above let the state change or the tab move on: judge again before navigating.
  if (exempt || !(await stillShows(tabId, url, committed)) || !isBlocked(url)) {
    return;
  }
  await redirect(tabId, url, committed);
}

// A committed document must still be the one the event reported. A navigation that has not
// committed yet has no tab URL to compare, so it is taken as is.
async function stillShows(tabId, url, committed) {
  if (!committed) {
    return true;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    return tab.url === url || tab.pendingUrl === url;
  } catch {
    return false;
  }
}

function applyYoutube(next) {
  setYoutubeChannels(next);
  sweep();
  return chrome.storage.local.set({ [YOUTUBE_KEY]: youtubeChannels });
}

function sendShield(tabId, on) {
  chrome.tabs.sendMessage(tabId, { type: MSG_SHIELD, on }, { frameId: 0 }).catch(() => {});
}

async function doSweep(announceShield) {
  await ready;
  const tabs = await chrome.tabs.query({});
  const urlOf = (tab) => tab.url || tab.pendingUrl || "";
  const candidates = tabs.filter((tab) => {
    const url = urlOf(tab);
    if (url.startsWith(BLOCKED_PAGE)) {
      return true;
    }
    return isBlocked(url);
  });
  const attached = candidates.length > 0 ? await attachedTabIds() : new Set();

  for (const tab of tabs) {
    const url = urlOf(tab);
    if (url.startsWith(BLOCKED_PAGE)) {
      const original = originalUrlFromQuery(new URL(url).search);
      if (original && (!isBlocked(original) || attached.has(tab.id))) {
        chrome.tabs.update(tab.id, { url: original }).catch(() => {});
      }
    } else if (isBlocked(url)) {
      if (attached.has(tab.id)) {
        sendShield(tab.id, true);
      } else {
        redirect(tab.id, url, true);
      }
    } else if (announceShield && verdict(url, PHASE_WORK).site) {
      sendShield(tab.id, false);
    }
  }
}

function sweep(announceShield = true) {
  sweepQueue = sweepQueue.then(() => doSweep(announceShield)).catch(() => {});
  return sweepQueue;
}

// A second sweep after the change repairs a redirect that was already in flight when the phase
// stopped blocking; the periodic sweep does not run in a non-blocking phase.
function sweepAfterChange() {
  sweep();
  setTimeout(() => sweep(false), SWEEP_MS);
}

function armBoundary() {
  clearTimeout(boundaryTimer);
  const at = nextBoundary(state, Date.now());
  if (at === null) {
    return;
  }
  const delay = Math.min(at - Date.now() + BOUNDARY_SLACK_MS, MAX_TIMER_MS);
  boundaryTimer = setTimeout(() => {
    armBoundary();
    sweepAfterChange();
  }, delay);
}

function applyState(nextState, nextHeadless) {
  if (!acceptState(state, nextState, freshConnection)) {
    return undefined;
  }
  freshConnection = false;
  state = nextState;
  if (typeof nextHeadless === "boolean") {
    headless = nextHeadless;
  }
  armBoundary();
  sweepAfterChange();
  return chrome.storage.local.set({ [STATE_KEY]: nextState });
}

function onHostMessage(message) {
  if (message?.type === "state" && message.state) {
    applyState(message.state, message.headless);
  } else if (message?.type === MSG_YOUTUBE) {
    applyYoutube(message.channels);
  } else if (message?.type === "down") {
    freshConnection = true;
  } else if (message?.type === "reply") {
    if (message.state) {
      applyState(message.state);
    }
    pendingRequests.get(message.id)?.({ ok: Boolean(message.ok), error: message.error });
  }
}

function failPendingRequests(error) {
  for (const settle of pendingRequests.values()) {
    settle({ ok: false, error });
  }
}

function connect() {
  if (port) {
    return;
  }
  try {
    port = chrome.runtime.connectNative(HOST_NAME);
  } catch {
    setTimeout(connect, RECONNECT_MS);
    return;
  }
  freshConnection = true;
  port.onMessage.addListener(onHostMessage);
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
    freshConnection = true;
    failPendingRequests("FocusGuard lost its connection to the block daemon.");
    setTimeout(connect, RECONNECT_MS);
  });
}

function requestHost(fields) {
  return new Promise((resolve) => {
    if (!port) {
      resolve({ ok: false, error: "FocusGuard cannot reach the block daemon." });
      return;
    }
    const id = nextRequestId;
    nextRequestId += 1;
    const timer = setTimeout(() => {
      pendingRequests.delete(id);
      resolve({ ok: false, error: "The block daemon did not answer." });
    }, HOST_REPLY_TIMEOUT_MS);
    pendingRequests.set(id, (reply) => {
      clearTimeout(timer);
      pendingRequests.delete(id);
      resolve(reply);
    });
    port.postMessage({ ...fields, id });
  });
}

// A tab is shielded when it is exempt only because an agent has the debugger attached.
async function shouldShield(tab) {
  await ready;
  if (!tab || !isBlocked(tab.url)) {
    return false;
  }
  return (await attachedTabIds()).has(tab.id);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === MSG_BREAK) {
    requestHost({ cmd: "break" }).then(sendResponse);
    return true;
  }
  if (message?.type === MSG_BLOCKED_LOADED) {
    if (sender.tab?.url) {
      restoreIfUnblocked(sender.tab.id, sender.tab.url);
    }
    return false;
  }
  if (message?.type === MSG_SHIELD_QUERY) {
    shouldShield(sender.tab).then(sendResponse);
    return true;
  }
  return false;
});

const topFrame = (listener) => (details) => {
  if (details.frameId === 0) {
    listener(details);
  }
};

chrome.webNavigation.onBeforeNavigate.addListener(
  topFrame((details) => checkTab(details.tabId, details.url))
);
for (const event of [
  chrome.webNavigation.onCommitted,
  chrome.webNavigation.onHistoryStateUpdated,
  chrome.webNavigation.onReferenceFragmentUpdated
]) {
  event.addListener(topFrame((details) => checkTab(details.tabId, details.url, true)));
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status) {
    checkTab(tabId, tab.url, true);
  }
});
chrome.tabs.onCreated.addListener((tab) => checkTab(tab.id, tab.pendingUrl || tab.url));
chrome.tabs.onReplaced.addListener((addedTabId) => {
  chrome.tabs
    .get(addedTabId)
    .then((tab) => checkTab(tab.id, tab.url, true))
    .catch(() => {});
});
chrome.tabs.onRemoved.addListener((tabId) => lastRedirect.delete(tabId));

chrome.alarms.onAlarm.addListener(() => {
  connect();
  sweep();
});
chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: KEEPALIVE_PERIOD_MINUTES });

// Catches agents that attach a debugger after the tab loaded, and agents that detach.
setInterval(() => {
  if (isBlockingPhase()) {
    sweep(false);
  }
}, SWEEP_MS);

ready.then(() => {
  armBoundary();
  connect();
  sweep();
});
