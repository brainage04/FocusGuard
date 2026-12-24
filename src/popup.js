import { clock, describe, keepRendered, wireBreakButton } from "./view.js";

const phase = document.getElementById("phase");
const endLabel = document.getElementById("end-label");
const end = document.getElementById("end");
const next = document.getElementById("next");
const breakButton = document.getElementById("break");
const errorLine = document.getElementById("error");

const PHASE_NAMES = { work: "Work", break: "Break", override: "Override", off: "Off" };
const END_LABELS = {
  work: "Work ends",
  break: "Break ends",
  override: "Override ends",
  off: "Block resumes"
};

wireBreakButton(breakButton, errorLine);

keepRendered((state) => {
  const view = describe(state, Date.now());
  const endTime = view.phase === "work" ? view.workEnd : view.phaseEnd;
  phase.textContent = PHASE_NAMES[view.phase];
  endLabel.textContent = END_LABELS[view.phase];
  end.textContent = endTime === null ? "-" : clock(endTime);
  if (view.phase === "work") {
    next.textContent = view.breakAvailable ? "Available now" : clock(view.nextBreakAt);
  } else {
    next.textContent = "-";
  }
  breakButton.hidden = !view.breakAvailable;
});
