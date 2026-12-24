#!/usr/bin/env python3
"""Stand-in for focus-blockd, used by scripts/e2e.js.

Speaks the control socket protocol of the FocusBlock daemon. The harness sets the state with
{"cmd":"_set","state":{...}} (a "_seq" key in "state" forces the seq, to send a stale state) and reads the number of
subscribers with {"cmd":"_stats"}.
"""

import asyncio
import json
import os
import sys
import time

BREAK_MINUTES = 5

state = {
    "version": 1,
    "seq": 0,
    "writtenAt": 0,
    "phase": "off",
    "phaseEnd": None,
    "workEnd": None,
    "nextBreakAt": None,
    "overrideAt": None,
    "reason": "outside hours",
}
subscribers = set()


def now_ms():
    return int(time.time() * 1000)


def publish(update, seq=None):
    state.update(update)
    state["seq"] = state["seq"] + 1 if seq is None else seq
    state["writtenAt"] = now_ms()
    line = (json.dumps(state) + "\n").encode()
    for writer in list(subscribers):
        try:
            writer.write(line)
        except Exception:
            subscribers.discard(writer)


def handle(request):
    cmd = request.get("cmd")
    if cmd == "status":
        return {"ok": True, "state": state}
    if cmd == "_set":
        update = dict(request["state"])
        publish(update, update.pop("_seq", None))
        return {"ok": True, "state": state}
    if cmd == "_stats":
        return {"ok": True, "subscribers": len(subscribers)}
    if cmd == "break":
        if state["phase"] != "work":
            return {"ok": False, "error": "A break can only start during work hours."}
        if state["nextBreakAt"] is not None and now_ms() < state["nextBreakAt"]:
            return {"ok": False, "error": "The next break is not available yet."}
        end = now_ms() + BREAK_MINUTES * 60_000
        publish({"phase": "break", "phaseEnd": end, "nextBreakAt": end + 60 * 60_000})
        return {"ok": True, "state": state}
    return {"ok": False, "error": f"unknown command {cmd!r}"}


async def serve_client(reader, writer):
    try:
        line = await reader.readline()
        if not line:
            return
        request = json.loads(line)
        if request.get("cmd") == "subscribe":
            subscribers.add(writer)
            writer.write((json.dumps(state) + "\n").encode())
            await writer.drain()
            await reader.read()
            return
        writer.write((json.dumps(handle(request)) + "\n").encode())
        await writer.drain()
    except (ConnectionError, json.JSONDecodeError):
        pass
    finally:
        subscribers.discard(writer)
        writer.close()


async def main(path):
    if os.path.exists(path):
        os.unlink(path)
    server = await asyncio.start_unix_server(serve_client, path)
    os.chmod(path, 0o666)
    print("ready", flush=True)
    async with server:
        await server.serve_forever()


if __name__ == "__main__":
    asyncio.run(main(sys.argv[1]))
