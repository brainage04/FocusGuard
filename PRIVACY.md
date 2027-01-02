# Privacy Policy

FocusGuard does not collect, store, sell, or transmit user data to anyone off the machine.

What it reads and where it goes:

- It reads the URLs of open tabs to decide whether a tab is on X, YouTube, Instagram, or Threads.
- It keeps the last block state (phase, break and work-end times) in the extension's local storage, so a restart of the browser's background worker does not lift the block.
- It remembers whether the native host reported a headless browser in session storage. This survives a background worker restart but not a browser restart.
- It talks only to the local native messaging host `dev.brainage.focus_guard`, which relays the state of the FocusBlock daemon on the same computer and passes on a "start break" request.
- While YouTube is blocked and the owner has listed channels to allow, it fetches the YouTube watch page of a video that is opened (`https://www.youtube.com/watch?v=<id>`), without cookies, to read which channel the video belongs to. It keeps only the video ID and its channel ID in local storage. This is the only request the extension makes to a server on the network.
- It asks Chrome which tabs have a debugger attached, so that tabs controlled by an agent on the same computer are not redirected.

FocusGuard does not:

- send tab URLs, page content, or browsing history anywhere
- contact any server other than youtube.com, and that one only as described above
- use analytics
- execute remotely hosted code

The content script that runs on X, YouTube, Instagram, and Threads pages reads no page content. It only asks the extension whether a cover should be shown.
