import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { effectivePhase, verdict } from "../src/rules.js";

const NON_WORK_PHASES = ["break", "off", "override", "lunch", "unknown-phase", "", undefined];

const EVERY_TARGET = [
  "https://x.com/",
  "https://x.com/home",
  "https://x.com/someone/status/123",
  "https://twitter.com/home",
  "https://www.youtube.com/",
  "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
  "https://www.youtube.com/shorts/dQw4w9WgXcQ",
  "https://www.youtube.com/feed/subscriptions",
  "https://youtu.be/dQw4w9WgXcQ",
  "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
  "https://www.instagram.com/",
  "https://www.instagram.com/reels/",
  "https://www.instagram.com/reels/abc/",
  "https://www.instagram.com/REELS/",
  "https://www.instagram.com//reels/",
  "https://www.instagram.com/explore",
  "https://www.instagram.com/explore/",
  "https://www.instagram.com/explore/tags/cats/",
  "https://www.instagram.com/p/abc/",
  "https://www.instagram.com/reel/abc",
  "https://www.instagram.com/reel/abc/",
  "https://www.instagram.com/someone/reel/abc/",
  "https://www.instagram.com/someone/p/abc/",
  "https://www.instagram.com/someone/",
  "https://www.instagram.com/direct/inbox/",
  "https://www.instagram.com/reelsfoo",
  "https://www.instagram.com/exploration/",
  "https://www.instagram.com/stories/someone/1/",
  "https://www.instagram.com/reels",
  "https://www.instagram.com/%72eels/",
  "https://instagram.com/reels/?x=1#y",
  "https://www.instagram.com/%E0%A4%A/",
  "https://www.threads.net/@someone",
  "https://www.threads.com/@someone"
];

test("in every phase except work, every blocked target opens", () => {
  for (const phase of NON_WORK_PHASES) {
    for (const url of EVERY_TARGET) {
      assert.equal(verdict(url, phase).blocked, false, `${phase}: ${url}`);
    }
  }
});

test("in work, every target stays blocked", () => {
  for (const url of EVERY_TARGET) {
    assert.equal(verdict(url, "work").blocked, true, url);
  }
});

test("lunch (phase off with reason lunch) and a running break are not work", () => {
  const lunch = { phase: "off", reason: "lunch", phaseEnd: 2_000, workEnd: null };
  assert.equal(effectivePhase(lunch, 1_000), "off");
  assert.equal(effectivePhase({ phase: "break", phaseEnd: 2_000, workEnd: 9_000 }, 1_000), "break");
});

test("the manifest injects only the shield: no content script curates or hides a page", () => {
  const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
  assert.deepEqual(
    manifest.content_scripts.map((script) => script.js),
    [["src/shield.js"]]
  );
});
