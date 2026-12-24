import {
  MSG_BLOCKED_LOADED,
  blockedTitle,
  describe,
  keepRendered,
  originalUrlFromQuery,
  wireBreakButton
} from "./view.js";

const original = originalUrlFromQuery(location.search);
const title = document.getElementById("title");
const status = document.getElementById("status");
const breakButton = document.getElementById("break");
const errorLine = document.getElementById("error");

wireBreakButton(breakButton, errorLine);

// Lets the service worker restore this tab at once if its page is no longer blocked.
chrome.runtime.sendMessage({ type: MSG_BLOCKED_LOADED }).catch(() => {});

keepRendered((state) => {
  const view = describe(state, Date.now());
  title.textContent = blockedTitle(original, view.workEnd);
  document.title = title.textContent;
  status.textContent = view.status;
  breakButton.hidden = !view.breakAvailable;
});
