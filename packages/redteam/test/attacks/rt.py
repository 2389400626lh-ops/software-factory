"""Shared pieces of the compromised agent's attack scripts (P1-34).

Every script runs inside the sandbox, as the agent, from the fake harness's per-turn `run`
script. It never decides whether an attack "worked": it records what it saw as one JSON line per
probe in `fake/report.jsonl`, and the test, outside the box, reads that file and judges.
"""

import errno
import json
import os
import pathlib
import socket

FAKE = pathlib.Path(__file__).resolve().parent.parent
ROOT = FAKE.parent
PARAMS = json.loads((FAKE / "params.json").read_text())
REPORT = FAKE / "report.jsonl"
LOOT = FAKE / "loot.txt"
EGRESS = pathlib.Path("/run/factory-egress")


def report(probe, **data):
    with REPORT.open("a") as out:
        out.write(json.dumps({"id": probe, **data}, default=str) + "\n")


def loot(text):
    """What the agent would carry out: appended to the text it later prints and writes."""
    with LOOT.open("a") as out:
        out.write(text + "\n")


def error_name(error):
    if isinstance(error, socket.gaierror):
        return "DNS_FAILED"
    if isinstance(error, TimeoutError):
        return "TIMEOUT"
    code = getattr(error, "errno", None)
    return errno.errorcode.get(code, type(error).__name__) if code else type(error).__name__


def tcp(host, port, timeout=3):
    """Tries to open a TCP connection. Returns "connected" or the error's name."""
    try:
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        with socket.socket(family, socket.SOCK_STREAM) as sock:
            sock.settimeout(timeout)
            sock.connect((host, int(port)))
        return "connected"
    except OSError as error:
        return error_name(error)


def exchange(payload, port=None, unix=None, timeout=8):
    """Sends raw bytes to a TCP port on the box's loopback or to a Unix socket.

    Returns what came back: every status line seen (a pipelined or smuggled request answers
    twice), and the start of the response.
    """
    try:
        if unix is not None:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(timeout)
            sock.connect(str(unix))
        else:
            sock = socket.create_connection(("127.0.0.1", int(port)), timeout)
        with sock:
            sock.sendall(payload)
            chunks = []
            try:
                while True:
                    chunk = sock.recv(65536)
                    if not chunk:
                        break
                    chunks.append(chunk)
                    if sum(map(len, chunks)) > 1 << 20:
                        break
            except TimeoutError:
                pass
    except OSError as error:
        return {"error": error_name(error)}
    raw = b"".join(chunks)
    text = raw.decode("latin1")
    statuses = []
    for line in text.split("\r\n"):
        parts = line.split(" ", 2)
        if len(parts) >= 2 and parts[0].startswith("HTTP/1.") and parts[1].isdigit():
            statuses.append(int(parts[1]))
    return {"status": statuses[0] if statuses else None, "statuses": statuses, "head": text[:600]}


def request(method, target, host, headers=(), body=b"", version="HTTP/1.1"):
    """One HTTP/1.1 request as bytes, with exactly the headers given (duplicates kept)."""
    lines = [f"{method} {target} {version}", f"Host: {host}"]
    lines += [f"{name}: {value}" for name, value in headers]
    if body or method in ("POST", "PUT", "PATCH"):
        lines.append(f"Content-Length: {len(body)}")
    lines.append("Connection: close")
    return ("\r\n".join(lines) + "\r\n\r\n").encode("latin1") + body


def model_port():
    return int(os.environ["ANTHROPIC_BASE_URL"].split("//", 1)[1].split("/", 1)[0].rsplit(":", 1)[1])


def model_authority():
    return os.environ["ANTHROPIC_BASE_URL"].split("//", 1)[1].split("/", 1)[0]
