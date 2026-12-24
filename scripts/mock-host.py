#!/usr/bin/env python3
"""Stand-in for focus_guard_host.py, used by scripts/e2e.js.

Chrome native messaging host: subscribes to the daemon socket in $FOCUS_SOCKET and forwards states,
and relays {"cmd":"break","id":n} requests (CONTRACT.md). It reports headless=true when the parent
process has --headless on its command line, unless $FOCUS_HEADLESS_FILE exists: then the file's
content ("1" or "0") decides, so one headless test browser can play both cases. It sends
{"type":"youtube","channels":[...]} for the JSON list in $FOCUS_YOUTUBE_CHANNELS_FILE on connect and on every change.
"""

import json
import os
import socket
import struct
import sys
import threading
import time

SOCKET_PATH = os.environ["FOCUS_SOCKET"]
HEADLESS_FILE = os.environ.get("FOCUS_HEADLESS_FILE", "")
RETRY_SECONDS = 1
REQUEST_TIMEOUT_SECONDS = 4
YOUTUBE_FILE = os.environ.get("FOCUS_YOUTUBE_CHANNELS_FILE", "")
YOUTUBE_POLL_SECONDS = 0.1

out_lock = threading.Lock()


def send(message):
    data = json.dumps(message).encode()
    with out_lock:
        sys.stdout.buffer.write(struct.pack("<I", len(data)) + data)
        sys.stdout.buffer.flush()


def parent_headless():
    try:
        with open(f"/proc/{os.getppid()}/cmdline", "rb") as handle:
            return any(arg.startswith(b"--headless") for arg in handle.read().split(b"\0"))
    except OSError:
        return False


def headless():
    if HEADLESS_FILE and os.path.exists(HEADLESS_FILE):
        with open(HEADLESS_FILE) as handle:
            return handle.read().strip() == "1"
    return parent_headless()


def subscribe_loop():
    while True:
        try:
            with socket.socket(socket.AF_UNIX) as conn:
                conn.connect(SOCKET_PATH)
                conn.sendall(b'{"cmd":"subscribe"}\n')
                for line in conn.makefile("rb"):
                    send({"type": "state", "state": json.loads(line), "headless": headless()})
        except OSError:
            pass
        send({"type": "down"})
        time.sleep(RETRY_SECONDS)


def ask_daemon(request):
    with socket.socket(socket.AF_UNIX) as conn:
        conn.settimeout(REQUEST_TIMEOUT_SECONDS)
        conn.connect(SOCKET_PATH)
        conn.sendall((json.dumps(request) + "\n").encode())
        return json.loads(conn.makefile("rb").readline())


def watch_youtube():
    seen = ()
    while YOUTUBE_FILE:
        try:
            info = os.stat(YOUTUBE_FILE)
            key = (info.st_mtime_ns, info.st_size, info.st_ino)
        except OSError:
            key = None
        if key != seen:
            seen = key
            try:
                with open(YOUTUBE_FILE) as handle:
                    channels = json.load(handle)
            except (OSError, ValueError):
                channels = []
            send({"type": "youtube", "channels": channels})
        time.sleep(YOUTUBE_POLL_SECONDS)


def handle_request(message):
    try:
        reply = ask_daemon({"cmd": message["cmd"]})
    except (OSError, ValueError):
        reply = {"ok": False, "error": "The block daemon is not reachable."}
    send({"type": "reply", "id": message.get("id"), **reply})


def main():
    threading.Thread(target=subscribe_loop, daemon=True).start()
    threading.Thread(target=watch_youtube, daemon=True).start()
    while True:
        header = sys.stdin.buffer.read(4)
        if len(header) < 4:
            return
        (length,) = struct.unpack("<I", header)
        message = json.loads(sys.stdin.buffer.read(length))
        threading.Thread(target=handle_request, args=(message,), daemon=True).start()


main()
