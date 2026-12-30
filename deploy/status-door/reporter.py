#!/usr/bin/env python3
"""Tells Bot HQ whether the Hermes Agent of this computer works (docs/status-door.md): "working" or not, and since when.
It asks Hermes on its own socket how many turns are on, takes that number and nothing else of the answer, and reads no chat,
memory or file.

  reporter.py <file>   the file: {"url": "https://…/bot-status", "key": "…"}, mode 600
"""
import http.client
import json
import os
import socket
import sys
import time
from pathlib import Path
from urllib.parse import urlsplit

SOCKET = str(Path(os.environ.get("HERMES_HOME") or Path.home() / ".hermes") / "gateway.sock")
ASK = b'{"verb": "active-work", "id": 1, "protocol": 1}\n'
LOOK = 1
# Bot HQ forgets "working" after 12 seconds and "not working" after 90.
AGAIN = {"working": 4, None: 30}


def works() -> bool:
    """Raises when Hermes runs but does not say."""
    with socket.socket(socket.AF_UNIX) as line:
        line.settimeout(6)
        try:
            line.connect(SOCKET)
        except (FileNotFoundError, ConnectionRefusedError):
            return False  # it does not run
        line.sendall(ASK)
        answer = b""
        while b"\n" not in answer and (more := line.recv(65536)):
            answer += more
    return int(json.loads(answer)["result"]["active_agents"]) > 0


def tell(url, key: str, state, since: int) -> None:
    kind = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    line = kind(url.hostname, url.port, timeout=8)
    try:
        body = json.dumps({"state": state, "since": since})
        line.request("POST", url.path, body, {"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
        status = line.getresponse().status
    finally:
        line.close()
    if status != 204:
        raise OSError(f"answer {status}")


def main() -> None:
    door = json.loads(Path(sys.argv[1]).read_text())
    url, key = urlsplit(door["url"]), door["key"]
    before, since, due, trouble, wait = "nothing yet", 0, 0.0, None, 2
    while True:
        try:
            now = "working" if works() else None
        except (OSError, ValueError, KeyError, TypeError):
            time.sleep(LOOK)
            continue  # nothing is said, so what Bot HQ knows runs out
        if now != before:
            before, since, due = now, int(time.time() * 1000), 0.0 if trouble is None else due
        if time.monotonic() >= due:
            try:
                tell(url, key, now, since)
                due, wait, said = time.monotonic() + AGAIN[now], 2, None
            except (OSError, http.client.HTTPException) as error:
                # Longer and longer, up to 5 minutes, and one line in the log for each new kind of trouble.
                due, wait, said = time.monotonic() + wait, min(wait * 2, 300), f"{type(error).__name__}: {error}"
            if said != trouble:
                trouble = said
                print(f"Bot HQ was not told: {said}" if said else "Bot HQ is told again", file=sys.stderr, flush=True)
        time.sleep(LOOK)


if __name__ == "__main__":
    main()
