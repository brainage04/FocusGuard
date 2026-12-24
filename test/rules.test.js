import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { BLOCKED_HOSTS, acceptState, effectivePhase, nextBoundary, verdict } from "../src/rules.js";

const NOW = 1_000_000;
const MIN = 60_000;

function state(overrides) {
  return {
    version: 1,
    seq: 1,
    writtenAt: NOW,
    phase: "work",
    phaseEnd: NOW + 60 * MIN,
    workEnd: NOW + 60 * MIN,
    nextBreakAt: NOW,
    overrideAt: null,
    reason: "workday",
    ...overrides
  };
}

test("Threads blocks both domains and www only during work", () => {
  for (const host of ["threads.net", "www.threads.net", "threads.com", "www.threads.com"]) {
    assert.deepEqual(verdict(`https://${host}/@someone`, "work"), {
      blocked: true,
      site: "Threads"
    });
    for (const phase of ["break", "off", "override"]) {
      assert.deepEqual(verdict(`https://${host}/@someone`, phase), {
        blocked: false,
        site: "Threads"
      });
    }
  }
  assert.equal(verdict("https://notthreads.com/", "work").blocked, false);
});

test("an expired lunch re-enables blocking even without a daemon update", () => {
  const lunch = state({
    phase: "off",
    reason: "lunch",
    phaseEnd: NOW + MIN,
    workEnd: NOW + 60 * MIN
  });
  assert.equal(effectivePhase(lunch, NOW), "off");
  assert.equal(effectivePhase(lunch, NOW + MIN), "work");
  assert.equal(effectivePhase(lunch, NOW + 60 * MIN), "off");
});

test("effectivePhase: no state and bad state are off", () => {
  assert.equal(effectivePhase(null, NOW), "off");
  assert.equal(effectivePhase(undefined, NOW), "off");
  assert.equal(effectivePhase({}, NOW), "off");
  assert.equal(effectivePhase({ phase: "bogus" }, NOW), "off");
});

test("effectivePhase: declared phase holds until phaseEnd", () => {
  for (const phase of ["work", "break", "override", "off"]) {
    assert.equal(effectivePhase(state({ phase }), NOW), phase);
    assert.equal(effectivePhase(state({ phase, phaseEnd: NOW + 1 }), NOW), phase);
  }
});

test("effectivePhase: null phaseEnd never ends the phase", () => {
  assert.equal(effectivePhase(state({ phase: "break", phaseEnd: null }), NOW + 999 * MIN), "break");
  assert.equal(effectivePhase(state({ phase: "work", phaseEnd: null }), NOW + 999 * MIN), "work");
});

test("effectivePhase: a break or override that ended falls back to work inside the work window", () => {
  for (const phase of ["break", "override"]) {
    const stale = state({ phase, phaseEnd: NOW - 1, workEnd: NOW + MIN });
    assert.equal(effectivePhase(stale, NOW), "work");
  }
});

test("effectivePhase: a break that ended after workEnd, or with no workEnd, is off", () => {
  assert.equal(
    effectivePhase(state({ phase: "break", phaseEnd: NOW - 1, workEnd: NOW }), NOW),
    "off"
  );
  assert.equal(
    effectivePhase(state({ phase: "override", phaseEnd: NOW - 5, workEnd: NOW - 1 }), NOW),
    "off"
  );
  assert.equal(
    effectivePhase(state({ phase: "break", phaseEnd: NOW - 1, workEnd: null }), NOW),
    "off"
  );
});

test("effectivePhase: boundary is exclusive of the end time", () => {
  const brk = state({ phase: "break", phaseEnd: NOW, workEnd: NOW + MIN });
  assert.equal(effectivePhase(brk, NOW - 1), "break");
  assert.equal(effectivePhase(brk, NOW), "work");
});

test("effectivePhase: work past its end is off, off stays off", () => {
  assert.equal(
    effectivePhase(state({ phase: "work", phaseEnd: NOW - 1, workEnd: NOW - 1 }), NOW),
    "off"
  );
  assert.equal(
    effectivePhase(state({ phase: "off", phaseEnd: NOW - 1, workEnd: null }), NOW),
    "off"
  );
  assert.equal(
    effectivePhase(state({ phase: "off", phaseEnd: NOW - 1, workEnd: NOW + MIN }), NOW),
    "off"
  );
});

test("nextBoundary: earliest future phaseEnd or workEnd", () => {
  assert.equal(nextBoundary(null, NOW), null);
  assert.equal(nextBoundary(state({ phase: "break", phaseEnd: NOW + 5 }), NOW), NOW + 5);
  assert.equal(nextBoundary(state({ phaseEnd: NOW - 1, workEnd: NOW + 7 }), NOW), NOW + 7);
  assert.equal(nextBoundary(state({ phaseEnd: null, workEnd: null }), NOW), null);
  assert.equal(nextBoundary(state({ phaseEnd: NOW, workEnd: NOW }), NOW), null);
});

test("acceptState: a lower seq on one connection is stale, equal or higher is accepted", () => {
  const current = { seq: 10 };
  assert.equal(acceptState(current, { seq: 9 }, false), false);
  assert.equal(acceptState(current, { seq: 10 }, false), true);
  assert.equal(acceptState(current, { seq: 11 }, false), true);
});

test("acceptState: the first state after a (re)connect or a down message is always accepted", () => {
  assert.equal(acceptState({ seq: 10 }, { seq: 1 }, true), true);
});

test("acceptState: no current state or a seq that is not a number is accepted", () => {
  assert.equal(acceptState(null, { seq: 1 }, false), true);
  assert.equal(acceptState({ seq: 10 }, {}, false), true);
  assert.equal(acceptState({ seq: 10 }, { seq: "3" }, false), true);
  assert.equal(acceptState({}, { seq: 3 }, false), true);
});

test("acceptState: nothing replaces a state with a missing one", () => {
  assert.equal(acceptState({ seq: 1 }, null, true), false);
  assert.equal(acceptState(null, undefined, false), false);
});

const BLOCKED_IN_WORK = [
  ["http://x.com/", "X"],
  ["https://x.com/home", "X"],
  ["https://www.x.com/", "X"],
  ["https://mobile.x.com/i/foo", "X"],
  ["https://twitter.com/", "X"],
  ["https://mobile.twitter.com/x", "X"],
  ["https://youtube.com/", "YouTube"],
  ["https://www.youtube.com/watch?v=1", "YouTube"],
  ["https://m.youtube.com/", "YouTube"],
  ["https://music.youtube.com/", "YouTube"],
  ["https://www.youtube.com/shorts/abc", "YouTube"],
  ["https://youtu.be/abc", "YouTube"],
  ["https://www.youtube-nocookie.com/embed/abc", "YouTube"],
  ["https://instagram.com/", "Instagram"],
  ["https://www.instagram.com/someone/", "Instagram"]
];

test("verdict: everything on a blocked host is blocked in work", () => {
  for (const [url, site] of BLOCKED_IN_WORK) {
    assert.deepEqual(verdict(url, "work"), { blocked: true, site }, url);
  }
});

test("verdict: override and off block nothing", () => {
  for (const [url, site] of BLOCKED_IN_WORK) {
    assert.deepEqual(verdict(url, "override"), { blocked: false, site }, url);
    assert.deepEqual(verdict(url, "off"), { blocked: false, site }, url);
  }
  assert.equal(verdict("https://x.com/", "nonsense").blocked, false);
  assert.equal(verdict("https://x.com/", undefined).blocked, false);
});

test("verdict: break opens X and every YouTube host", () => {
  for (const url of ["https://x.com/", "https://twitter.com/a", "https://www.x.com/home"]) {
    assert.equal(verdict(url, "break").blocked, false, url);
  }
  for (const url of [
    "https://youtube.com/",
    "https://www.youtube.com/",
    "https://m.youtube.com/",
    "https://music.youtube.com/",
    "https://www.youtube.com/shorts/abc",
    "https://youtu.be/abc",
    "https://www.youtube-nocookie.com/embed/abc"
  ]) {
    assert.equal(verdict(url, "break").blocked, false, url);
  }
});

test("verdict: lookalike hosts are not matched", () => {
  for (const url of [
    "https://notx.com/",
    "https://fx.com/",
    "https://x.com.evil.test/",
    "https://evil.test/x.com",
    "https://evil.test/?u=https://x.com",
    "https://xx.com/",
    "https://api.fxtwitter.com/status/1",
    "https://t.co/abc",
    "https://nottwitter.com/",
    "https://myyoutube.com/",
    "https://youtube.com.evil.test/",
    "https://instagram.com.evil.test/",
    "https://notinstagram.com/",
    "https://youtu.be.evil.test/",
    "https://example.com/",
    "http://x.com@evil.test/",
    "https://evil.test/#@x.com"
  ]) {
    assert.deepEqual(verdict(url, "work"), { blocked: false, site: "" }, url);
  }
  assert.equal(verdict("http://evil.test@x.com/", "work").blocked, true);
});

test("verdict: Google account and OAuth pages are not YouTube", () => {
  const consent =
    "https://accounts.google.com/signin/oauth/id?authuser=1&part=abc&flowName=GeneralOAuthFlow" +
    "&client_id=1.apps.googleusercontent.com&requestPath=/signin/oauth/v3/consent" +
    "&scope=https://www.googleapis.com/auth/youtube&redirect_uri=http://localhost:1455/callback";
  for (const url of [
    consent,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=1.apps.googleusercontent.com&scope=openid",
    "https://accounts.google.com/v3/signin/accountchooser?service=youtube&continue=https://www.youtube.com/",
    "https://accounts.google.com/ServiceLogin?service=youtube&continue=https://www.youtube.com/signin",
    "https://accounts.youtube.com/accounts/SetSID?ssdc=1&sidt=abc&continue=https://accounts.google.com/",
    "https://accounts.youtube.com/accounts/CheckConnection?pmpo=https://accounts.google.com",
    "https://ACCOUNTS.YouTube.com./accounts/SetSID"
  ]) {
    for (const phase of ["work", "break"]) {
      assert.deepEqual(verdict(url, phase), { blocked: false, site: "" }, `${phase} ${url}`);
    }
  }
  for (const url of [
    "https://www.youtube.com/signin",
    "https://studio.youtube.com/",
    "https://accounts.youtube.com.evil.test/",
    "https://music.youtube.com/"
  ]) {
    assert.equal(verdict(url, "work").blocked, !url.includes("evil"), url);
  }
});

test("verdict: hosts are case-insensitive and a trailing dot is ignored", () => {
  assert.equal(verdict("HTTPS://WWW.YouTube.COM/", "work").blocked, true);
  assert.equal(verdict("https://X.COM/", "work").blocked, true);
  assert.equal(verdict("https://x.com./", "work").blocked, true);
  assert.equal(verdict("https://www.youtube.com./shorts/a", "break").blocked, false);
  assert.equal(verdict("https://x.com:8443/", "work").blocked, true);
});

test("verdict: only http and https are judged", () => {
  for (const url of [
    "chrome-extension://dahegffegkbgacmgnmpkbeblkmgkmgjl/src/blocked.html?u=https%3A%2F%2Fx.com%2F",
    "chrome://extensions/",
    "about:blank",
    "file:///x.com/",
    "ftp://x.com/",
    "javascript:alert('x.com')",
    "data:text/html,x.com",
    "blob:https://x.com/uuid",
    "ws://x.com/"
  ]) {
    assert.equal(verdict(url, "work").blocked, false, url);
  }
});

test("verdict: bad input never throws", () => {
  for (const url of [
    "",
    "not a url",
    "http://",
    "https://[",
    "//x.com/",
    "x.com",
    null,
    undefined,
    42,
    {}
  ]) {
    assert.deepEqual(verdict(url, "work"), { blocked: false, site: "" }, String(url));
  }
});

test("manifest content scripts and web-accessible page cover every blocked host", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  const expected = BLOCKED_HOSTS.map((host) => `*://*.${host}/*`).sort();
  assert.deepEqual([...manifest.content_scripts[0].matches].sort(), expected);
  assert.deepEqual([...manifest.web_accessible_resources[0].matches].sort(), expected);
  assert.equal(manifest.content_scripts[0].run_at, "document_start");
  assert.notEqual(manifest.content_scripts[0].all_frames, true);
});
