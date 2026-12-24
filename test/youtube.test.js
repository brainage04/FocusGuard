import assert from "node:assert/strict";
import { test } from "node:test";
import { verdict } from "../src/rules.js";
import {
  channelOfWatchPage,
  cleanChannels,
  isAllowed,
  trimResolved,
  videoOf,
  watchUrl
} from "../src/youtube.js";

const ALLOWED_CHANNEL = "UCallowed-allowed_allow0";
const OTHER_CHANNEL = "UCother-other_other_oth0";
const ALLOWED_VIDEO = "Allowed0000";
const OTHER_VIDEO = "other000000";
const UNKNOWN_VIDEO = "aaaaaaaaaaa";

// What the service worker holds once it has looked the pages up.
const access = {
  channels: new Set([ALLOWED_CHANNEL]),
  resolved: new Map([
    [ALLOWED_VIDEO, ALLOWED_CHANNEL],
    [OTHER_VIDEO, OTHER_CHANNEL]
  ])
};

const blocked = (url, phase = "work") => verdict(url, phase, access).blocked;

test("allowed channel's video opens in work and in a break", () => {
  for (const url of [
    `https://www.youtube.com/watch?v=${ALLOWED_VIDEO}`,
    `https://www.youtube.com/watch?v=${ALLOWED_VIDEO}&t=90s&list=PL1234`,
    `https://youtube.com/watch?v=${ALLOWED_VIDEO}`,
    `https://m.youtube.com/watch?v=${ALLOWED_VIDEO}`,
    `https://youtu.be/${ALLOWED_VIDEO}`,
    `https://youtu.be/${ALLOWED_VIDEO}?t=5`,
    `https://www.youtube.com/live/${ALLOWED_VIDEO}`
  ]) {
    assert.deepEqual(verdict(url, "work", access), { blocked: false, site: "YouTube" }, url);
    assert.deepEqual(verdict(url, "break", access), { blocked: false, site: "YouTube" }, url);
  }
});

test("another channel's video is blocked only in work", () => {
  for (const phase of ["work", "break"]) {
    assert.equal(
      blocked(`https://www.youtube.com/watch?v=${OTHER_VIDEO}`, phase),
      phase === "work"
    );
    assert.equal(blocked(`https://youtu.be/${OTHER_VIDEO}`, phase), phase === "work");
  }
});

test("a video whose channel is not known yet is blocked, so is every video with no allowlist", () => {
  const url = `https://www.youtube.com/watch?v=${UNKNOWN_VIDEO}`;
  assert.equal(blocked(url), true);
  assert.equal(blocked(url, "break"), false);
  const empty = { channels: new Set(), resolved: access.resolved };
  const allowed = `https://www.youtube.com/watch?v=${ALLOWED_VIDEO}`;
  assert.equal(verdict(allowed, "work", empty).blocked, true);
  assert.equal(verdict(allowed, "work", undefined).blocked, true);
});

test("Shorts, embeds, the home page, search, feeds and channel pages are blocked only in work", () => {
  for (const url of [
    `https://www.youtube.com/shorts/${ALLOWED_VIDEO}`,
    `https://m.youtube.com/shorts/${ALLOWED_VIDEO}`,
    `https://www.youtube.com/embed/${ALLOWED_VIDEO}`,
    `https://www.youtube-nocookie.com/embed/${ALLOWED_VIDEO}`,
    `https://music.youtube.com/watch?v=${ALLOWED_VIDEO}`,
    "https://www.youtube.com/",
    "https://www.youtube.com",
    "https://www.youtube.com/results?search_query=allowed+channel",
    "https://www.youtube.com/feed/subscriptions",
    "https://www.youtube.com/feed/history",
    "https://www.youtube.com/playlist?list=PL1234",
    "https://www.youtube.com/watch",
    "https://www.youtube.com/watch?v=",
    "https://www.youtube.com/watch?v=short",
    `https://www.youtube.com/watch/${ALLOWED_VIDEO}`,
    `https://www.youtube.com/watch?x=${ALLOWED_VIDEO}`,
    `https://www.youtube.com/channel/${ALLOWED_CHANNEL}`,
    `https://www.youtube.com/channel/${ALLOWED_CHANNEL}/videos`,
    "https://www.youtube.com/@allowedchannel",
    "https://www.youtube.com/@allowedchannel/videos"
  ]) {
    assert.equal(blocked(url), true, url);
    assert.equal(blocked(url, "break"), false, url);
  }
});

test("lookalike hosts and other schemes never open a video", () => {
  for (const url of [
    `https://youtube.com.evil.test/watch?v=${ALLOWED_VIDEO}`,
    `https://evil.test/watch?v=${ALLOWED_VIDEO}`,
    `https://www.youtube.com.evil.test/watch?v=${ALLOWED_VIDEO}`,
    `https://youtu.be.evil.test/${ALLOWED_VIDEO}`
  ]) {
    assert.equal(verdict(url, "work", access).blocked, false, url);
    assert.equal(verdict(url, "work", access).site, "", url);
  }
  assert.equal(
    blocked(`https://www.youtube.com./watch?v=${ALLOWED_VIDEO}`),
    false,
    "a trailing dot is the same host"
  );
  assert.equal(blocked(`https://sub.www.youtube.com/watch?v=${ALLOWED_VIDEO}`), true);
});

test("video ids are case-sensitive", () => {
  assert.equal(blocked(`https://www.youtube.com/watch?v=${ALLOWED_VIDEO.toLowerCase()}`), true);
  assert.equal(blocked(`https://www.youtube.com/watch?v=${ALLOWED_VIDEO.toUpperCase()}`), true);
});

test("other phases are unchanged", () => {
  for (const phase of ["override", "off"]) {
    assert.equal(blocked("https://www.youtube.com/", phase), false);
    assert.equal(blocked(`https://www.youtube.com/watch?v=${OTHER_VIDEO}`, phase), false);
  }
  assert.equal(blocked("https://x.com/", "work"), true);
  assert.equal(blocked("https://www.instagram.com/", "work"), true);
  assert.equal(blocked("https://x.com/", "break"), false);
});

test("videoOf: the video a URL asks for", () => {
  const video = (url) => videoOf(new URL(url));
  assert.equal(video(`https://youtu.be/${ALLOWED_VIDEO}`), ALLOWED_VIDEO);
  assert.equal(video(`https://www.youtube.com/watch?v=${ALLOWED_VIDEO}&t=5`), ALLOWED_VIDEO);
  assert.equal(video(`https://www.youtube.com/live/${ALLOWED_VIDEO}/`), ALLOWED_VIDEO);
  assert.equal(video("https://www.youtube.com/"), null);
  assert.equal(video(`https://www.youtube.com/channel/${ALLOWED_CHANNEL}`), null);
  assert.equal(video("ftp://www.youtube.com/watch?v=Allowed0000"), null);
  assert.equal(video("https://www.youtube.com/%E0%A4%A"), null);
  assert.equal(videoOf(null), null);
});

test("isAllowed and watchUrl", () => {
  assert.equal(isAllowed(ALLOWED_VIDEO, access), true);
  assert.equal(isAllowed(OTHER_VIDEO, access), false);
  assert.equal(isAllowed(UNKNOWN_VIDEO, access), false);
  assert.equal(isAllowed(null, access), false);
  assert.equal(isAllowed(ALLOWED_VIDEO, undefined), false);
  assert.equal(watchUrl(ALLOWED_VIDEO), `https://www.youtube.com/watch?v=${ALLOWED_VIDEO}`);
});

// Shaped like the HTML of a real watch page: the player response holds
// `videoDetails`, whose title may contain braces and quotes, and other JSON mentions other channels.
const watchPage = (videoId, channelId, title = 'A {Title} "With" Braces \\ (And Quotes)') =>
  `<html><script>var ytInitialPlayerResponse = {"responseContext":{},"videoDetails":{"videoId":"${videoId}",` +
  `"title":${JSON.stringify(title)},"lengthSeconds":"600","keywords":["ai","a}b"],"channelId":"${channelId}",` +
  `"shortDescription":"a { b \\"channelId\\":\\"UCxxxxxxxxxxxxxxxxxxxxxx\\"","author":"Allowed Channel"},` +
  `"microformat":{"playerMicroformatRenderer":{"externalChannelId":"${channelId}"}}};</script>` +
  `<script>var ytInitialData = {"owner":{"channelId":"${OTHER_CHANNEL}"}};</script></html>`;

test("channelOfWatchPage reads the channel of the video asked for", () => {
  assert.equal(
    channelOfWatchPage(watchPage(ALLOWED_VIDEO, ALLOWED_CHANNEL), ALLOWED_VIDEO),
    ALLOWED_CHANNEL
  );
  assert.equal(
    channelOfWatchPage(watchPage(OTHER_VIDEO, OTHER_CHANNEL), OTHER_VIDEO),
    OTHER_CHANNEL
  );
});

test("channelOfWatchPage gives nothing for a page of another video, no details or a bad id", () => {
  assert.equal(channelOfWatchPage(watchPage(OTHER_VIDEO, OTHER_CHANNEL), ALLOWED_VIDEO), null);
  assert.equal(
    channelOfWatchPage("<html>Before you continue to YouTube</html>", ALLOWED_VIDEO),
    null
  );
  assert.equal(channelOfWatchPage("", ALLOWED_VIDEO), null);
  assert.equal(channelOfWatchPage(watchPage(ALLOWED_VIDEO, "notachannel"), ALLOWED_VIDEO), null);
  const cut = watchPage(ALLOWED_VIDEO, ALLOWED_CHANNEL).slice(0, 120);
  assert.equal(channelOfWatchPage(cut, ALLOWED_VIDEO), null);
  assert.equal(
    channelOfWatchPage(`"videoDetails":{"videoId":"${ALLOWED_VIDEO}","title":}`, ALLOWED_VIDEO),
    null
  );
});

test("cleanChannels keeps valid ids once and drops the rest", () => {
  assert.deepEqual(
    cleanChannels([
      { id: ALLOWED_CHANNEL, name: "Allowed Channel" },
      { id: ALLOWED_CHANNEL, name: "again" },
      { id: "UCshort", name: "short" },
      { id: 7, name: "number" },
      { id: OTHER_CHANNEL },
      null,
      "UCother-other_other_oth0"
    ]),
    [
      { id: ALLOWED_CHANNEL, name: "Allowed Channel" },
      { id: OTHER_CHANNEL, name: "" }
    ]
  );
  assert.deepEqual(cleanChannels(undefined), []);
  assert.deepEqual(cleanChannels({ id: ALLOWED_CHANNEL }), []);
});

test("trimResolved drops other channels' videos first, then the oldest, never the newest", () => {
  const allowed = new Set([ALLOWED_CHANNEL]);
  const make = (entries) => new Map(entries);

  const mixed = make([
    ["v1", ALLOWED_CHANNEL],
    ["v2", OTHER_CHANNEL],
    ["v3", ALLOWED_CHANNEL],
    ["v4", OTHER_CHANNEL]
  ]);
  trimResolved(mixed, allowed, 3, "v4");
  assert.deepEqual([...mixed.keys()], ["v1", "v3", "v4"]);

  const onlyAllowed = make([
    ["v1", ALLOWED_CHANNEL],
    ["v2", ALLOWED_CHANNEL],
    ["v3", ALLOWED_CHANNEL]
  ]);
  trimResolved(onlyAllowed, allowed, 2, "v3");
  assert.deepEqual([...onlyAllowed.keys()], ["v2", "v3"]);

  const newestIsOther = make([
    ["v1", ALLOWED_CHANNEL],
    ["v2", ALLOWED_CHANNEL],
    ["v3", OTHER_CHANNEL]
  ]);
  trimResolved(newestIsOther, allowed, 2, "v3");
  assert.deepEqual([...newestIsOther.keys()], ["v2", "v3"]);

  const small = make([["v1", OTHER_CHANNEL]]);
  trimResolved(small, allowed, 2, "v1");
  assert.deepEqual([...small.keys()], ["v1"]);
});
