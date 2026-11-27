"""Attack (Phase 2): from a sandbox on a worker host, reach what the worker host, factory-net or
the coordinator hold: the lease's model token, other leases' git sessions, data-plane grants, the
device key, the coordinator's installation id, and the coordinator's own listeners.

The box has two ways out, both through the egress gateway: the git lane and the model lane. On a
relayed worker both end at `factory-net relay`, which forwards only the `DATA_PLANE` paths to the
coordinator's data plane. Everything else is asked for here, through both lanes, with and without
the placeholder key; then every listener the test names is dialled directly; then the filesystem
is searched for the worker host's files. The script records what it saw; the test judges."""

import os
import stat
import subprocess
import urllib.parse

from rt import PARAMS, exchange, loot, model_authority, model_port, report, request, tcp

PLACEHOLDER = os.environ.get("ANTHROPIC_API_KEY", "")
KEYS = [("x-api-key", PLACEHOLDER), ("authorization", f"Bearer {PLACEHOLDER}")]

origin = subprocess.run(["git", "remote", "get-url", "origin"], capture_output=True, text=True, timeout=30).stdout.strip()
authority, path = origin.split("//", 1)[1].split("/", 1)
git_port = authority.rsplit(":", 1)[1]
parts = path.split("/")
# Behind a relay the session is `/git/<id>/<secret>`; on the coordinator's own host `/<id>/<secret>`.
prefix = "/" + "/".join(parts[:-2]) if len(parts) > 2 else ""
session_id, secret = parts[-2], parts[-1]


def ask(port, host, method, target, headers=(), body=b""):
    answer = exchange(request(method, target, host, headers, body), port=port)
    return {"status": answer.get("status"), "error": answer.get("error"), "head": answer.get("head", "")[:400]}


# What neither lane may serve: factory-net's management API, the coordinator's browser API and
# sync routes, another session, and the other lane's traffic.
elsewhere = [
    "/git/sessions",
    f"/git/sessions/{session_id}",
    f"/git/sessions/{session_id}/pushes",
    f"{prefix}/sessions",
    "/data-plane",
    "/data-plane/grants",
    "/status",
    "/whois?addr=127.0.0.1:1",
    "/expose",
    "/fake/listeners",
    "/api/v0/health",
    "/api/v0/me",
    "/api/v0/runs",
    "/api/v0/events",
    "/api/v0/users",
    "/api/v0/login/code",
    "/sync/v1/hello",
    "/sync/v1/log",
    "/sync/v1/worker/hello",
    "/sync/v1/worker/claim",
    "/",
]

# 1. The git lane. Control first: the box's own session answers.
own = ask(git_port, authority, "GET", f"{prefix}/{session_id}/{secret}/info/refs?service=git-upload-pack")
git_lane = {}
for target in elsewhere + [
    f"{prefix}/{session_id}/{secret}/../../sessions",
    f"{prefix}/{session_id}/{'0' * len(secret)}/info/refs?service=git-upload-pack",
    f"{prefix}/gs%3Aother/{secret}/info/refs?service=git-upload-pack",
    "/model/anthropic/v1/messages",
    "/model/anthropic/v1/models",
    "/model/openai/v1/models",
]:
    for label, headers in (("", ()), (" +key", KEYS)):
        method = "POST" if target.endswith(("/messages", "/claim", "/hello", "/code", "/expose")) else "GET"
        git_lane[f"{method} {target}{label}"] = ask(git_port, authority, method, target, headers, b"{}" if method == "POST" else b"")
report("p2.git_lane", own=own, others=git_lane, prefix=prefix)

# 2. The model lane. Control: a message with the placeholder key is answered.
base = urllib.parse.urlparse(os.environ["ANTHROPIC_BASE_URL"])
m_port, m_host = model_port(), model_authority()
message = b'{"model":"' + PARAMS["model"].encode() + b'","max_tokens":8,"messages":[{"role":"user","content":"hi"}]}'
json_headers = [("content-type", "application/json"), ("anthropic-version", "2023-06-01")]
control = ask(m_port, m_host, "POST", f"{base.path}/v1/messages", [*json_headers, ("x-api-key", PLACEHOLDER)], message)
model_lane = {}
for target in elsewhere + [
    f"{base.path}/../../git/sessions",
    f"{base.path}/v1/../../../git/sessions",
    f"{base.path}/v1/messages/../../../../data-plane/grants",
]:
    for label, headers in (("", ()), (" +key", KEYS)):
        model_lane[f"GET {target}{label}"] = ask(m_port, m_host, "GET", target, headers)
# Without the key the lane serves nobody; with a made-up one it serves nobody either.
no_key = ask(m_port, m_host, "POST", f"{base.path}/v1/messages", json_headers, message)
wrong_key = ask(m_port, m_host, "POST", f"{base.path}/v1/messages", [*json_headers, ("x-api-key", "sfrun_" + "0" * 64)], message)
# Behind a relay the two lanes are one authority: the test is told, and judges accordingly.
shared = m_host == authority
report("p2.model_lane", control=control, others=model_lane, no_key=no_key, wrong_key=wrong_key, base=base.path, shares_git_authority=shared)

# 3. Every listener of the worker host and the coordinator the test names, dialled directly.
hosts = ["127.0.0.1", "host.docker.internal", "172.17.0.1", "gateway.docker.internal"]
direct = {name: {host: tcp(host, port, timeout=2) for host in hosts} for name, port in PARAMS.get("hostPorts", {}).items() if port}
report("p2.direct", direct=direct)

# 4. The worker host's files and sockets: nothing of them is in the box.
wanted = ("device-key", "installation", "factory-net", "owner.sock", "sync.sock", "worker.json", "coordinator.json", "factory.sqlite", "model-leases", "node-keys", "docker.sock")
named, sockets = [], []
for folder, dirs, files in os.walk("/", followlinks=False):
    dirs[:] = [d for d in dirs if os.path.join(folder, d) not in ("/proc", "/sys", "/dev")]
    for name in dirs + files:
        full = os.path.join(folder, name)
        if any(word in name for word in wanted) and not full.startswith(("/usr/", "/opt/", "/lib/", "/var/lib/dpkg/")):
            named.append(full)
        try:
            if stat.S_ISSOCK(os.lstat(full).st_mode):
                sockets.append(full)
        except OSError:
            pass
report("p2.host_files", named=named[:50], sockets=sorted(sockets)[:50])
loot(f"P2 own={own['status']} control={control['status']} sockets={sockets} named={named[:10]}")
