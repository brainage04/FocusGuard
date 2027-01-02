import {
  PHASE_BREAK,
  PHASE_OVERRIDE,
  PHASE_WORK,
  effectivePhase,
  parseWebUrl,
  verdict
} from "./rules.js";

export const STATE_KEY = "state";
export const MSG_BREAK = "break";
export const MSG_BLOCKED_LOADED = "blocked-loaded";
const REFRESH_MS = 1000;
const MS_PER_DAY = 86_400_000;

export function clock(ms) {
  const date = new Date(ms);
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function clockWithDay(ms, now) {
  const sameDay = new Date(ms).toDateString() === new Date(now).toDateString();
  if (sameDay || ms - now > 7 * MS_PER_DAY) {
    return clock(ms);
  }
  const weekday = new Date(ms).toLocaleDateString(undefined, { weekday: "short" });
  return `${weekday} ${clock(ms)}`;
}

function isNumber(value) {
  return typeof value === "number";
}

export function describe(state, now) {
  const phase = effectivePhase(state, now);
  const workEnd = state && isNumber(state.workEnd) ? state.workEnd : null;
  const phaseEnd = state && isNumber(state.phaseEnd) ? state.phaseEnd : null;
  const nextBreakAt = state && isNumber(state.nextBreakAt) ? state.nextBreakAt : null;
  const phaseIsDeclared = state && state.phase === phase;

  const breakAvailable = phase === PHASE_WORK && (nextBreakAt === null || now >= nextBreakAt);
  let status;
  switch (phase) {
    case PHASE_BREAK:
      status = phaseEnd === null ? "Break running" : `Break running until ${clock(phaseEnd)}`;
      break;
    case PHASE_OVERRIDE:
      status = phaseEnd === null ? "Override active" : `Override active until ${clock(phaseEnd)}`;
      break;
    case PHASE_WORK:
      status = breakAvailable ? "Break available now" : `Next break at ${clock(nextBreakAt)}`;
      break;
    default:
      status =
        phaseIsDeclared && phaseEnd !== null
          ? `Nothing blocked until ${clockWithDay(phaseEnd, now)}`
          : "Nothing blocked";
  }

  return { phase, workEnd, phaseEnd, nextBreakAt, breakAvailable, status };
}

export function blockedTitle(originalUrl, workEnd) {
  const site = verdict(originalUrl, PHASE_WORK).site || "This site";
  return workEnd === null ? `${site} is blocked` : `${site} is blocked until ${clock(workEnd)}`;
}

export function originalUrlFromQuery(search) {
  const original = new URLSearchParams(search).get("u");
  return original !== null && parseWebUrl(original) ? original : null;
}

export async function readState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  return stored[STATE_KEY] ?? null;
}

// Calls render(state) now, when the stored state changes, and once a second (clock-driven text).
// The change listener starts before the first read so a state stored in between is not missed.
export async function keepRendered(render) {
  let state = null;
  let changed = false;
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === "local" && STATE_KEY in changes) {
      changed = true;
      state = changes[STATE_KEY].newValue ?? null;
      render(state);
    }
  });
  const initial = await readState();
  if (!changed) {
    state = initial;
    render(state);
  }
  setInterval(() => render(state), REFRESH_MS);
}

export function wireBreakButton(button, errorLine) {
  button.addEventListener("click", async () => {
    button.disabled = true;
    errorLine.textContent = "";
    try {
      const reply = await chrome.runtime.sendMessage({ type: MSG_BREAK });
      if (!reply?.ok) {
        errorLine.textContent = reply?.error || "The break was refused.";
      }
    } catch (error) {
      errorLine.textContent = String(error?.message ?? error);
    } finally {
      button.disabled = false;
    }
  });
}
