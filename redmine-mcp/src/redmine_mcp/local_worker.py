"""Private HTTP worker owned by the Node.js local service."""

import os
import sys
import re
from threading import Thread

from redmine_mcp.__main__ import main


def exit_when_parent_closes() -> None:
    # The parent owns the write end after sending the token. EOF also covers abrupt exits.
    try:
        os.read(sys.stdin.fileno(), 1)
    finally:
        os._exit(0)


if __name__ == "__main__":
    token = sys.stdin.buffer.readline(128).strip().decode("ascii")
    if not re.fullmatch(r"[A-Za-z0-9_-]{64}", token):
        raise ValueError("Invalid worker token")
    Thread(target=exit_when_parent_closes, daemon=True).start()
    main(
        local_token=token,
        port=0,
        ready=lambda port: print(port, flush=True),
    )
