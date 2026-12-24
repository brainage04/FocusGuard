import { isAllowed, videoOf } from "./youtube.js";

export const PHASE_WORK = "work";
export const PHASE_BREAK = "break";
export const PHASE_OVERRIDE = "override";
export const PHASE_OFF = "off";

const SITE_X = "X";
const SITE_YOUTUBE = "YouTube";
const SITE_INSTAGRAM = "Instagram";
const SITE_THREADS = "Threads";

// A host matches when it equals a registrable name here or ends with "." plus that name.
const SITES = new Map([
  ["x.com", SITE_X],
  ["twitter.com", SITE_X],
  ["youtube.com", SITE_YOUTUBE],
  ["youtu.be", SITE_YOUTUBE],
  ["youtube-nocookie.com", SITE_YOUTUBE],
  ["instagram.com", SITE_INSTAGRAM],
  ["threads.net", SITE_THREADS],
  ["threads.com", SITE_THREADS]
]);

// Hosts under a blocked name that are not the site itself. accounts.youtube.com is Google's
// sign-in helper (SetSID, CheckConnection), which Google account and OAuth logins redirect through.
const NOT_THE_SITE = new Set(["accounts.youtube.com"]);

export const BLOCKED_HOSTS = [...SITES.keys()];

export function effectivePhase(state, now) {
  if (!state) {
    return PHASE_OFF;
  }

  const { phase, phaseEnd, workEnd } = state;
  const ended = typeof phaseEnd === "number" && now >= phaseEnd;
  const workOpen = typeof workEnd === "number" && now < workEnd;

  switch (phase) {
    case PHASE_WORK:
      return ended && !workOpen ? PHASE_OFF : PHASE_WORK;
    case PHASE_BREAK:
    case PHASE_OVERRIDE:
      if (!ended) {
        return phase;
      }
      return workOpen ? PHASE_WORK : PHASE_OFF;
    case PHASE_OFF:
      return state.reason === "lunch" && ended && workOpen ? PHASE_WORK : PHASE_OFF;
    default:
      return PHASE_OFF;
  }
}

// The earliest moment after `now` at which effectivePhase can change by itself, or null.
export function nextBoundary(state, now) {
  if (!state) {
    return null;
  }

  const upcoming = [state.phaseEnd, state.workEnd].filter(
    (time) => typeof time === "number" && time > now
  );
  return upcoming.length > 0 ? Math.min(...upcoming) : null;
}

// Whether a state from the host replaces the current one. A late reply (seq N) can arrive after a
// newer pushed state (seq N+1) because the host answers requests and forwards pushes from two
// threads, so a lower seq on one connection is stale. `fresh` is true until the first state after
// a (re)connect or a "down" message: the daemon may have restarted by then.
export function acceptState(current, incoming, fresh) {
  if (!incoming) {
    return false;
  }
  if (fresh || !current || typeof current.seq !== "number" || typeof incoming.seq !== "number") {
    return true;
  }
  return incoming.seq >= current.seq;
}

function siteForHost(hostname) {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (NOT_THE_SITE.has(host)) {
    return "";
  }
  const labels = host.split(".");
  for (let start = 0; start < labels.length; start += 1) {
    const site = SITES.get(labels.slice(start).join("."));
    if (site) {
      return site;
    }
  }
  return "";
}

export function parseWebUrl(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  return url.protocol === "http:" || url.protocol === "https:" ? url : null;
}

export function verdict(urlString, phase, youtube) {
  const url = parseWebUrl(urlString);
  if (!url) {
    return { blocked: false, site: "" };
  }

  const site = siteForHost(url.hostname);
  if (!site || phase !== PHASE_WORK) {
    return { blocked: false, site };
  }
  return { blocked: !(site === SITE_YOUTUBE && isAllowed(videoOf(url), youtube)), site };
}
