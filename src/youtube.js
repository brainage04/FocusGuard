// The YouTube videos that may open for an allowed channel, and how a watch page's channel is read.
// Everything here is pure: the service worker does the fetching and the caching.

const PAGE_HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com"]);
const SHORT_HOST = "youtu.be";
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
export const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const VIDEO_DETAILS_KEY = '"videoDetails":';

function pathSegments(pathname) {
  let path = pathname;
  try {
    path = decodeURIComponent(path);
  } catch {
    return null;
  }
  return path.split("/").slice(1);
}

function withoutTrailingSlash(segments) {
  return segments.at(-1) === "" ? segments.slice(0, -1) : segments;
}

// The video a watch URL asks for, or null: home, search, feeds, Shorts, embeds, playlists, channel
// pages and other YouTube hosts all stay blocked.
export function videoOf(url) {
  if (!url || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return null;
  }
  const host = url.hostname.toLowerCase().replace(/\.+$/, "");
  const segments = pathSegments(url.pathname);
  if (!segments) {
    return null;
  }
  const parts = withoutTrailingSlash(segments);

  if (host === SHORT_HOST) {
    return parts.length === 1 && VIDEO_ID.test(parts[0]) ? parts[0] : null;
  }
  if (!PAGE_HOSTS.has(host)) {
    return null;
  }
  if (parts.length === 1 && parts[0] === "watch") {
    const id = url.searchParams.get("v");
    return VIDEO_ID.test(id ?? "") ? id : null;
  }
  if (parts.length === 2 && parts[0] === "live" && VIDEO_ID.test(parts[1])) {
    return parts[1];
  }
  return null;
}

// Whether the video belongs to an allowed channel. `access.resolved` maps a video ID to the channel
// ID its watch page named; a video that has not been looked up yet is not allowed.
export function isAllowed(video, access) {
  if (!video || !access) {
    return false;
  }
  const channel = access.resolved.get(video);
  return channel !== undefined && access.channels.has(channel);
}

// Keeps `resolved` (video ID -> channel ID, oldest first) within `max` entries. The oldest video of
// a channel that is not allowed goes first: it is blocked either way and costs one more lookup. An
// allowed video goes only when nothing else is left, and `keep` (the video just added) never does,
// because its lookup would repeat every sweep.
export function trimResolved(resolved, channels, max, keep) {
  while (resolved.size > max) {
    const others = [...resolved.keys()].filter((video) => video !== keep);
    if (others.length === 0) {
      return;
    }
    resolved.delete(others.find((video) => !channels.has(resolved.get(video))) ?? others[0]);
  }
}

export function watchUrl(video) {
  return `https://www.youtube.com/watch?v=${video}`;
}

// The JSON object that starts at text[start] ("{"), cut out by counting braces outside strings.
function objectAt(text, start) {
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === "\\") {
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
    } else if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return text.slice(start, index + 1);
      }
    }
  }
  return null;
}

// The channel ID of a watch page's HTML: the `videoDetails` of the player response, which must be
// the details of the video asked for. Null when the page has none (unavailable, consent page).
export function channelOfWatchPage(html, videoId) {
  const at = html.indexOf(`${VIDEO_DETAILS_KEY}{"videoId":"${videoId}"`);
  if (at < 0) {
    return null;
  }
  const text = objectAt(html, at + VIDEO_DETAILS_KEY.length);
  if (!text) {
    return null;
  }
  try {
    const details = JSON.parse(text);
    return details.videoId === videoId && CHANNEL_ID.test(details.channelId ?? "")
      ? details.channelId
      : null;
  } catch {
    return null;
  }
}

// The list the native host sends: entries with a valid channel ID and a name, one per ID.
export function cleanChannels(values) {
  if (!Array.isArray(values)) {
    return [];
  }
  const byId = new Map();
  for (const value of values) {
    if (typeof value?.id === "string" && CHANNEL_ID.test(value.id) && !byId.has(value.id)) {
      byId.set(value.id, { id: value.id, name: typeof value.name === "string" ? value.name : "" });
    }
  }
  return [...byId.values()];
}
