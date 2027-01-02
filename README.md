# FocusGuard

Chrome Manifest V3 extension that blocks X, YouTube, Instagram and Threads during work hours. It is one part of FocusBlock: a root daemon decides the phase (work, break, override, off) and publishes it, a native messaging host hands it to this extension, and the extension applies it to each tab.

Extension ID: `dahegffegkbgacmgnmpkbeblkmgkmgjl` (set by the `key` field in `manifest.json`). The daemon and the native host live outside this repo.

See [PRIVACY.md](./PRIVACY.md) for what the extension reads and where it sends it.

## Rules

`src/rules.js` holds the rules as pure functions.

| Phase    | X (x.com, twitter.com) | YouTube (all hosts) | Instagram | Threads (threads.net, threads.com) |
| -------- | ---------------------- | ------------------- | --------- | ---------------------------------- |
| work     | blocked                | blocked             | blocked   | blocked                            |
| break    | open                   | open                | open      | open                               |
| override | open                   | open                | open      | open                               |
| off      | open                   | open                | open      | open                               |

- Only `work` blocks anything. `break`, `override`, `off` and any other phase open every page, and nothing is hidden or filtered inside a page.
- A host matches when it is the listed name or a subdomain of it, case-insensitively and ignoring a trailing dot. `notx.com` and `x.com.evil.test` do not match.
- YouTube hosts: `youtube.com` (including `m.`, `music.`, and Shorts), `youtu.be`, `youtube-nocookie.com`. All are open during a break.
- Threads hosts: `threads.net` and `threads.com`, including subdomains such as `www.`.
- Videos of allowed YouTube channels (see "YouTube allowlist") are the exception during work.
- Only `http` and `https` URLs are judged. The extension's own pages and other schemes are never blocked.
- `effectivePhase(state, now)` falls back by itself when the daemon is silent: a `break` or `override` whose `phaseEnd` has passed becomes `work` while `now < workEnd`, otherwise `off`. A `work` state whose `phaseEnd` has passed with `workEnd` also passed is `off`. With no state ever received nothing is blocked.

## How it works

- `src/sw.js` (service worker): connects to the native host `dev.brainage.focus_guard` with `chrome.runtime.connectNative` and reconnects after 1 s. It stores the last state in `chrome.storage.local` and the agent session's `headless` flag in `chrome.storage.session`, so a restarted worker neither loses the phase nor blocks a headless browser before the host reconnects. A timer fires at the next `phaseEnd` or `workEnd` so a break ends on time even when the daemon's push is late. A 30 s alarm starts the worker again if Chrome stopped it, and the worker reconnects; the alarm is created only when it is missing or has the wrong period, so a worker restart does not reset its schedule.
- Per-tab enforcement: each tab is judged on `webNavigation.onBeforeNavigate`, `onCommitted`, `onHistoryStateUpdated` (in-page navigation such as YouTube opening `/shorts/x`), `onReferenceFragmentUpdated`, and `tabs.onUpdated`, `onCreated`, `onReplaced`. A blocked tab goes to `src/blocked.html?u=<original URL>`. A document that already loaded is replaced from inside the page, so Back does not return to the blocked URL.
- State order: the host answers requests and forwards pushes from two threads, so a late reply can arrive after a newer push. A state whose `seq` is lower than the current one is ignored (`acceptState` in `src/rules.js`), except the first state after a (re)connect or a `down` message, and any state without a numeric `seq`.
- Redirect decisions are re-checked after each `await` (debugger lookup, tab lookup): if the phase stopped blocking or the tab moved on, the tab is not redirected. One more sweep runs 1 s after every state change or boundary, so a redirect that was already in flight is repaired.
- Late arrivals: when a tab's URL becomes `blocked.html` (`tabs.onUpdated`, `webNavigation.onCommitted`, or a message from `blocked.js` on load), the service worker checks the original URL against the current phase and the tab's debugger exemption, and sends the tab back at once if it is no longer blocked. This repairs a replacement that a busy renderer delivered after the phase changed.
- Sweeps: whenever a state message arrives or a boundary timer fires, every tab (including discarded ones) is checked. Newly blocked tabs are redirected, and tabs on `blocked.html` whose original URL is no longer blocked go back to it. While a phase blocks something, the same sweep runs every second.
- `src/blocked.html`: shows `<site> is blocked until HH:MM` (the work end, local time, 24 h), the break status, and a **Start break** button when a break is available. It updates when the stored state changes.
- `src/popup.html` (toolbar popup): phase, end of the current phase, next break time, and the same button.

## YouTube allowlist

The native host sends `{"type":"youtube","channels":[{"id":"UC...","name":"..."}]}` on connect and on every change of its channel list. The extension keeps the list in `chrome.storage.local` and matches on `id` only.

During work, a tab opens when it shows a video of a listed channel: `/watch?v=<id>` on `youtube.com`, `www.` or `m.`, `/live/<id>`, and `youtu.be/<id>`. During a break all YouTube tabs are open.

During work, everything else on YouTube stays blocked: the home page, search, feeds, playlists, channel pages, Shorts, `/embed/` and `youtube-nocookie.com` in a tab, `music.youtube.com` and every other channel's video. Clicking a recommendation of another channel from an allowed video ends on the block page. Only tabs are judged, as for every other blocked URL: a YouTube iframe inside another site is not. A channel page is blocked because YouTube's Miniplayer keeps playing a video from before the block while the page changes.

How the channel is found (`src/youtube.js`, `lookUpChannel` in `src/sw.js`): a video is blocked until its channel is known. The service worker fetches `https://www.youtube.com/watch?v=<id>` without cookies and reads the channel from the page's own data: the `videoDetails` object of the player response, which must be the video asked for, and its `channelId`. A title never decides. The result is kept per video (at most 500, in `chrome.storage.local`, so a restarted worker does not block a playing video; videos of other channels are dropped first). The tab shows the block page until the answer arrives, then goes to the video (`restoreIfUnblocked`); a lookup that fails or finds no channel leaves the video blocked and is tried again after 30 s. Nothing is looked up while the list is empty. Blocking has the same timing as for every blocked URL: the redirect follows the navigation event, so a page can start to load before it.

## Agent sessions

A coding agent can read the web through another extension that attaches `chrome.debugger` to the tabs it controls, or through a headless browser.

- When the native host reports `headless: true`, nothing is blocked.
- A tab for which `chrome.debugger.getTargets()` reports `attached: true` is not redirected.
- For such a tab, while the phase blocks its URL, the content script `src/shield.js` draws a full-viewport cover reading "Blocked by FocusGuard (agent session)" inside a closed shadow root. The page DOM is still readable. The cover is removed while the tab is hidden and when the phase stops blocking the URL. If the cover is removed from the DOM, the script puts it back. While the cover is on, the script exits fullscreen (an element in fullscreen is in the top layer and renders above the cover) and exits it again whenever the page re-enters it, and it swallows key, wheel, and touch-move events in the capture phase so the page behind cannot be driven by keys or scrolling. Those listeners are registered once at `document_start`, ahead of page scripts, and act only while the cover is up, so a capture listener the page adds to `window` still runs after them. Input an agent dispatches to that tab is swallowed too.

Facts measured with `scripts/e2e.js` on Chromium 157 (the "FACT" lines in its output):

- `getTargets()` reports `attached: true` for a tab while another extension holds `chrome.debugger` on it, and `false` after it detaches. Putting the tab in a tab group changes nothing.
- It reports `attached: true` while an external client holds a DevTools protocol session to the tab, whether over the page's own WebSocket (what opening DevTools uses) or through `Target.attachToTarget` on the browser WebSocket, and `false` again once the client disconnects. A client that only connected, without sending a command, already counts.
- `chrome.debugger.attach` from another extension fails on a tab that shows `blocked.html` ("Cannot access a chrome-extension:// URL of different extension"). An external protocol client can attach there, and the next sweep then sends that tab back to its original URL.

## Run in Chrome

1. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select this directory.
2. The extension needs the native host `dev.brainage.focus_guard` to receive a state. Without it nothing is blocked. The daemon and the native host aren't published, so you need your own. `src/sw.js` shows what the extension expects from the host.

To install it by policy, pack a CRX signed with a key of your own. A new key gives a new extension ID, which the native host's manifest has to name in `allowed_origins`.

## Development

The tooling needs Node.js `^20.19.0`, `^22.13.0`, or `>=24`. The extension has no build step.

```sh
npm install
npm run check      # eslint + prettier --check
npm test           # node --test test/*.test.js
node scripts/e2e.js
```

`npm test` runs the unit tests for `effectivePhase`, `nextBoundary`, `acceptState`, and `verdict` in `test/rules.test.js`, plus a check that the manifest's host patterns cover every blocked host. `test/youtube.test.js` covers the YouTube allowlist: allowed video, other channel's video, a video not looked up yet, Shorts, embeds, the home page and feeds, channel pages, lookalike hosts, the reader of a watch page's channel, the cache trimming, and the list the host sends. `test/non-work.test.js` pins that every phase except work opens every blocked URL, and that the manifest injects only `src/shield.js`. `test/sw.test.js` runs the service worker against a fake `chrome` for wake ordering, stale `seq` handling, the persisted agent session flag, serialized storage writes and the keepalive alarm; `test/view.test.js` covers the initial state read race in `keepRendered`.

### End-to-end harness

`node scripts/e2e.js` loads the extension into headless Chromium and prints a `PASS` or `FAIL` line with the milliseconds each check took, and `FACT` lines for the debugger measurements above. It exits non-zero when any check fails.

It starts:

- a local server on 127.0.0.1 (http and https on one port) that serves one small page for any path, with a button that calls `history.pushState`. Chromium maps `x.com`, `*.x.com`, `www.youtube.com`, and `www.instagram.com` to it with `--host-resolver-rules`, so no request leaves the machine.
- `scripts/mock-daemon.py`, a stand-in for the daemon that speaks the control socket protocol and takes `{"cmd":"_set","state":{...}}` from the harness.
- `scripts/mock-host.py`, a stand-in for the native host. It reports `headless` from the parent's command line unless the harness has written a file that overrides it.
- `scripts/e2e-relay/`, a tiny extension that plays the Browser Relay by calling `chrome.debugger.attach`.
- Chromium with `--headless=new`, `--load-extension`, and a throwaway profile whose `NativeMessagingHosts/` holds the host manifest. Headless Chromium runs native messaging hosts.

The harness never attaches a debugger to the tabs it judges, because that would exempt them. It opens tabs and reads their URLs over the remote-debugging HTTP endpoints.

Environment variables:

| Variable                                     | Meaning                                                                                                                                                                                                               |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHROMIUM`                                   | Chromium binary. Default `chromium` from `PATH`. Branded Chrome ignores `--load-extension`, so use Chromium (for example `nix build nixpkgs#chromium --no-link --print-out-paths`).                                   |
| `E2E_TMP`                                    | Directory for the throwaway profile, socket, and certificate. Default the system temp dir. Removed at the end.                                                                                                        |
| `DAEMON`                                     | `mock` (default) or `real`. `real` runs the real `focus_blockd.py` and `focus_guard_host.py` instead of the mock and runs the `R` checks below instead of checks 1-10.                                                |
| `FOCUS_BLOCKD`, `FOCUS_HOST`, `FOCUS_PYTHON` | With `DAEMON=real`: paths of `focus_blockd.py` and `focus_guard_host.py`, and a Python that has the `holidays` package (default `python3`). `PYTHONPATH` must contain the directory of the daemon's `workday` module. |
| `E2E_HEADED`                                 | `1` runs Chromium headed under `xvfb-run` (no `--headless` on its command line). Use it with `DAEMON=real` for the block checks, because they need a host that reports `headless: false`.                             |

On a machine with managed Chromium policies, `/etc/chromium/policies/managed` can break the harness. With `NativeMessagingUserLevelHosts` set to false, Chromium ignores the host manifest in the throwaway profile and the extension never connects. Run the harness in a mount namespace where that directory is empty, for example `unshare -Urm sh -c 'mount --bind <empty dir> /etc/chromium/policies && exec unshare -U --map-user=$(id -u) --map-group=$(id -g) -- node scripts/e2e.js'`, and unset `DISPLAY` and `WAYLAND_DISPLAY` so Chromium does not try the desktop.

With `DAEMON=real` the daemon runs with a 6 s break, 4 s gap, and 5 s override delay, and a work window that covers the whole day. Run it twice:

```sh
DAEMON=real E2E_HEADED=1 FOCUS_BLOCKD=... FOCUS_HOST=... FOCUS_PYTHON=... PYTHONPATH=... node scripts/e2e.js   # R1-R5
DAEMON=real FOCUS_BLOCKD=... FOCUS_HOST=... FOCUS_PYTHON=... PYTHONPATH=... node scripts/e2e.js              # R6 (headless Chromium)
```

R1 to R5: work blocks a YouTube SPA navigation. A `break` request opens X, YouTube and every Instagram page including reels and Explore, and the x.com tab is blocked again at the break's end. An `override` request opens everything. Restarting the daemon with a work window that is not today gives phase off and the host reconnects. R6: a headless Chromium with the real host leaves x.com open. Chromium rewrites its own `/proc/<pid>/cmdline` into one space-separated argument, so the host must look for `--headless` inside that argument, not only at the start of a NUL-separated one.

Checks it makes:

1. Work: a YouTube tab that pushes `/shorts/x` ends on `blocked.html`, and so does a page showing an allowed channel's video that pushes `/shorts/x`. In a break, an Instagram page that pushes `/reels/` stays open.
2. Off: `x.com` stays open; switching to work redirects the open tab.
3. Break: `x.com`, YouTube (including Shorts), `/reel/abc`, `/p/abc`, Instagram `/reels/` and `/explore/` load.
4. The `x.com` tab is redirected at the break's `phaseEnd`, both when the daemon pushes `work` and when it stays silent (the service worker's timer).
5. Switching to off sends the blocked tab back to its original URL.
6. `headless: true` from the host leaves `x.com` open in work.
7. An attached tab: stays open, shows the shield (checked by a one-pixel screenshot), loses it in a break, regains it in work, and is redirected after the debugger detaches.
8. An external protocol client on `blocked.html` restores the tab; the tab is blocked again when the client leaves.
9. Back from `blocked.html` reaches the page before the in-page navigation.
10. The shield is removed while the exempt tab is hidden and returns when it is shown.
11. An attached tab in fullscreen is taken out of fullscreen when work starts, and again when the page re-enters it; keys are swallowed while the shield is on, also for a `window` capture listener the page registered before work started, and reach the page after it is removed.
12. A pushed state with a lower `seq` is ignored; one with a higher `seq` is applied (the mock daemon's `_seq` key forces the seq).
13. With the debugger lookup held by 1.5 s, a work to off change during an in-flight redirect leaves the tab open.
14. A tab that lands on `blocked.html` for x.com while the phase is off goes back to x.com at once; while the phase is work it stays.

## Release package

```sh
npm run build:zip
```

Writes `dist/focus-guard-<version>.zip` (the version from `package.json`, currently `focus-guard-0.3.4.zip`) with `manifest.json`, `icons/`, and `src/`. `npm run reload:extension` reloads an unpacked copy in a Chrome that runs with `--remote-debugging-port=9222`.

## Files

- `manifest.json`: permissions (`nativeMessaging`, `tabs`, `webNavigation`, `storage`, `debugger`, `alarms`), service worker, popup, content scripts.
- `src/rules.js`: phase and URL rules, no `chrome.*` calls.
- `src/sw.js`: native host connection, per-tab enforcement, sweeps, agent exemption.
- `src/view.js`, `src/blocked.*`, `src/popup.*`, `src/style.css`: the blocked page and the popup.
- `src/shield.js`: content script for exempt tabs.
- `test/`: unit tests. `scripts/`: end-to-end harness, mock daemon and host, build and reload helpers.
- `icons/`: icon source and PNGs.
