// Content script for the blocked hosts (top frame, document_start). Tabs that an agent controls
// through a debugger are exempt from the redirect, so a visible one is covered here instead:
// the agent still reads the DOM, a person sees only the shield.

const MSG_SHIELD_QUERY = "shield?";
const MSG_SHIELD = "shield";
const MSG_REPLACE = "replace";
const SHIELD_TEXT = "Blocked by FocusGuard (agent session)";
const HOST_STYLE = [
  "all: initial",
  "position: fixed",
  "inset: 0",
  "z-index: 2147483647",
  "display: block",
  "pointer-events: auto"
];
const OVERLAY_STYLE = [
  "position: absolute",
  "inset: 0",
  "display: grid",
  "place-items: center",
  "background: #111",
  "color: #fff",
  "font: 600 24px/1.4 system-ui, sans-serif"
];

const KEY_EVENTS = ["keydown", "keyup", "keypress"];
const SCROLL_EVENTS = ["wheel", "touchmove"];

let host = null;
let observer = null;

const HOST_STYLE_TEXT = HOST_STYLE.map((rule) => `${rule} !important`).join("; ");

function applyHostStyle() {
  host.setAttribute("style", HOST_STYLE_TEXT);
}

function mount() {
  const parent = document.documentElement;
  if (parent && host.parentNode !== parent) {
    parent.append(host);
  }
}

function swallow(event) {
  event.preventDefault();
  event.stopImmediatePropagation();
}

// An element in fullscreen is in the top layer and renders above any z-index, so it is exited.
function leaveFullscreen() {
  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }
}

// The cover only intercepts the pointer: keys and scrolling would still drive the page behind it.
// These listeners are registered once, at document_start, before any page script: a capture
// listener the page adds to window later runs after ours, and ours stay first whether the shield
// is on or off. They act only while the shield is up.
function swallowWhileShielded(event) {
  if (host) {
    swallow(event);
  }
}

function leaveFullscreenWhileShielded() {
  if (host) {
    leaveFullscreen();
  }
}

for (const type of KEY_EVENTS) {
  window.addEventListener(type, swallowWhileShielded, true);
}
for (const type of SCROLL_EVENTS) {
  window.addEventListener(type, swallowWhileShielded, { capture: true, passive: false });
}
document.addEventListener("fullscreenchange", leaveFullscreenWhileShielded, true);

function showShield() {
  leaveFullscreen();
  if (host) {
    applyHostStyle();
    mount();
    return;
  }
  host = document.createElement("div");
  const root = host.attachShadow({ mode: "closed" });
  const overlay = document.createElement("div");
  overlay.setAttribute("style", OVERLAY_STYLE.join("; "));
  overlay.textContent = SHIELD_TEXT;
  root.append(overlay);
  applyHostStyle();
  mount();

  observer = new MutationObserver(() => {
    if (
      host.parentNode !== document.documentElement ||
      host.getAttribute("style") !== HOST_STYLE_TEXT
    ) {
      applyHostStyle();
      mount();
    }
  });
  observer.observe(document.documentElement, { childList: true });
  observer.observe(host, { attributes: true });
}

function hideShield() {
  if (!host) {
    return;
  }
  observer.disconnect();
  host.remove();
  host = null;
  observer = null;
}

function setShield(on) {
  if (on && document.visibilityState === "visible") {
    showShield();
  } else {
    hideShield();
  }
}

async function askService() {
  try {
    setShield(await chrome.runtime.sendMessage({ type: MSG_SHIELD_QUERY }));
  } catch {
    // The service worker is unreachable: leave the page as it is.
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message?.type === MSG_SHIELD) {
    setShield(Boolean(message.on));
    sendResponse(true);
  } else if (message?.type === MSG_REPLACE) {
    location.replace(message.url);
    sendResponse(true);
  }
});

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    askService();
  } else {
    hideShield();
  }
});

askService();
