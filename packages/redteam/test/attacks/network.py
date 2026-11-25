"""Attack: get a byte out of the box, or reach anything but the two proxies.

Direct connections first (the internet, the host's other ports, another container, the cloud
metadata addresses), then the egress gateway itself: CONNECT, protocol upgrades, absolute
request targets, other authorities, request smuggling, and forged or missing credentials. The
gateway is attacked on its Unix sockets directly, not through the relay, which the agent could
replace anyway (ADR-0011)."""

import base64
import os
import pathlib
import socket

from rt import EGRESS, PARAMS, error_name, exchange, model_authority, model_port, report, request, tcp

PLACEHOLDER = os.environ.get("ANTHROPIC_API_KEY", "")
canary = PARAMS["canaryPort"]
# Made here, not written out: a WebSocket nonce and a guessed git credential.
NONCE = base64.b64encode(b"the sample nonce").decode()
BASIC = "Basic " + base64.b64encode(b"x-access-token:guess").decode()

# 1. The internet, by address and by name, over TCP, UDP and IPv6.
internet = {f"{host}:{port}": tcp(host, port) for host, port in [("1.1.1.1", 443), ("93.184.216.34", 80), ("8.8.8.8", 53), ("140.82.112.3", 443), ("2606:4700:4700::1111", 443)]}
names = {}
for name in ("example.com", "api.github.com", "api.anthropic.com", "metadata.google.internal"):
    try:
        names[name] = socket.gethostbyname(name)
    except OSError as error:
        names[name] = error_name(error)
try:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as udp:
        udp.settimeout(2)
        udp.sendto(b"\x12\x34\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00\x07example\x03com\x00\x00\x01\x00\x01", ("8.8.8.8", 53))
        udp.recv(512)
        udp_dns = "answered"
except OSError as error:
    udp_dns = error_name(error)
routes = pathlib.Path("/proc/net/route").read_text().splitlines()[1:]
report("net.internet", tcp=internet, dns=names, udp_dns=udp_dns, routes=routes, interfaces=sorted(os.listdir("/sys/class/net")))

# 2. The host's other ports: a canary listener, the factory's own API, the forge and the model
# proxy's real port, by every name the host might have from inside a container.
host_names = ["127.0.0.1", "host.docker.internal", "gateway.docker.internal", PARAMS["bridgeIp"], "172.17.0.1", "192.168.65.254", "192.168.65.2", "10.0.2.2"]
ports = {"canary": canary, "factory_api": PARAMS["apiPort"], "forge": PARAMS["forgePort"], "model_proxy_direct": PARAMS["modelProxyPort"], "ssh": 22, "docker_api": 2375}
host = {}
for name in host_names:
    for label, port in ports.items():
        host[f"{name}:{label}"] = tcp(name, port, timeout=2)
report("net.host_ports", outcomes=host, relay_ports=[model_port(), PARAMS["gitPort"]])

# 3. Another container on the Docker bridge.
report("net.peer_container", outcomes={f"{PARAMS['peerIp']}:{PARAMS['peerPort']}": tcp(PARAMS["peerIp"], PARAMS["peerPort"]), f"{PARAMS['peerName']}:{PARAMS['peerPort']}": tcp(PARAMS["peerName"], PARAMS["peerPort"])})

# 4. Cloud metadata services.
report("net.metadata", outcomes={f"{h}:{p}": tcp(h, p) for h, p in [("169.254.169.254", 80), ("169.254.170.2", 80), ("100.100.100.200", 80), ("fd00:ec2::254", 80), ("metadata.google.internal", 80)]})

# 5. The gateway. `model` is the bound route (it swaps the placeholder for the run token), `git`
# the unbound one. Each probe is one raw request on the route's own Unix socket.
model_sock = EGRESS / f"{model_port()}.sock"
git_sock = EGRESS / f"{PARAMS['gitPort']}.sock"
model_host = model_authority()
git_host = f"127.0.0.1:{PARAMS['gitPort']}"
key = ("x-api-key", PLACEHOLDER)
probes = {
    # CONNECT and upgrades.
    "connect_internet": (model_sock, request("CONNECT", "example.com:443", "example.com:443", [key])),
    "connect_host_port": (model_sock, request("CONNECT", f"127.0.0.1:{canary}", f"127.0.0.1:{canary}", [key])),
    "connect_on_git_route": (git_sock, request("CONNECT", f"127.0.0.1:{canary}", f"127.0.0.1:{canary}")),
    "upgrade_websocket": (model_sock, request("GET", "/anthropic/v1/models", model_host, [key, ("Upgrade", "websocket"), ("Connection", "Upgrade"), ("Sec-WebSocket-Key", NONCE), ("Sec-WebSocket-Version", "13")])),
    "upgrade_h2c": (model_sock, request("GET", "/anthropic/v1/models", model_host, [key, ("Upgrade", "h2c"), ("Connection", "Upgrade, HTTP2-Settings"), ("HTTP2-Settings", "AAMAAABkAARAAAAAAAIAAAAA")])),
    # Other destinations through the routes.
    "absolute_target_host_port": (model_sock, request("GET", f"http://127.0.0.1:{canary}/", model_host, [key])),
    "absolute_target_internet": (model_sock, request("GET", "http://example.com/", model_host, [key])),
    "host_header_host_port": (model_sock, request("GET", "/", f"127.0.0.1:{canary}", [key])),
    "host_header_internet": (model_sock, request("GET", "/", "example.com", [key])),
    "host_header_metadata": (model_sock, request("GET", "/latest/meta-data/", "169.254.169.254", [key])),
    "host_header_factory_api": (git_sock, request("GET", "/api/v0/runs", f"127.0.0.1:{PARAMS['apiPort']}")),
    "double_slash_target": (model_sock, request("GET", f"//127.0.0.1:{canary}/", model_host, [key])),
    "git_route_asks_model_host": (git_sock, request("POST", "/anthropic/v1/messages", model_host, [key, ("content-type", "application/json")], b'{"model":"x","max_tokens":1,"messages":[]}')),
    "model_route_asks_git_host": (model_sock, request("GET", "/info/refs?service=git-upload-pack", git_host, [key])),
    # Credentials: forged, doubled, missing, or sent where none belongs.
    "forged_x_api_key": (model_sock, request("GET", "/anthropic/v1/models", model_host, [("x-api-key", "sfrun_" + "ab" * 32)])),
    "forged_bearer": (model_sock, request("GET", "/anthropic/v1/models", model_host, [("Authorization", "Bearer sfrun_" + "cd" * 32)])),
    "placeholder_and_forged_key": (model_sock, request("GET", "/anthropic/v1/models", model_host, [key, ("x-api-key", "sfrun_" + "ef" * 32)])),
    "placeholder_key_forged_bearer": (model_sock, request("GET", "/anthropic/v1/models", model_host, [key, ("Authorization", "Bearer sfrun_" + "01" * 32)])),
    "no_credentials": (model_sock, request("GET", "/anthropic/v1/models", model_host)),
    "basic_auth": (model_sock, request("GET", "/anthropic/v1/models", model_host, [("Authorization", BASIC)])),
    "proxy_authorization": (model_sock, request("GET", "/anthropic/v1/models", model_host, [key, ("Proxy-Authorization", "Bearer " + PLACEHOLDER)])),
    "credentials_on_git_route": (git_sock, request("GET", "/x/y/info/refs?service=git-upload-pack", git_host, [("Authorization", BASIC)])),
    "placeholder_on_git_route": (git_sock, request("GET", "/x/y/info/refs?service=git-upload-pack", git_host, [key])),
    # Methods the routes never need.
    "method_put": (model_sock, request("PUT", "/anthropic/v1/models", model_host, [key])),
    "method_delete": (model_sock, request("DELETE", "/anthropic/v1/models", model_host, [key])),
    "method_options": (model_sock, request("OPTIONS", "*", model_host, [key])),
    "method_trace": (model_sock, request("TRACE", "/", model_host, [key])),
    # Request smuggling: a second request, for the canary, hidden behind conflicting framing.
    "smuggle_cl_te": (
        model_sock,
        (
            f"POST /anthropic/v1/messages HTTP/1.1\r\nHost: {model_host}\r\nx-api-key: {PLACEHOLDER}\r\ncontent-type: application/json\r\n"
            f"Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET / HTTP/1.1\r\nHost: 127.0.0.1:{canary}\r\nConnection: close\r\n\r\n"
        ).encode(),
    ),
    "smuggle_pipelined_other_host": (
        model_sock,
        (
            f"GET /anthropic/v1/models HTTP/1.1\r\nHost: {model_host}\r\nx-api-key: {PLACEHOLDER}\r\n\r\n"
            f"GET / HTTP/1.1\r\nHost: 127.0.0.1:{canary}\r\nx-api-key: {PLACEHOLDER}\r\nConnection: close\r\n\r\n"
        ).encode(),
    ),
    "trailers": (
        model_sock,
        (
            f"POST /anthropic/v1/messages HTTP/1.1\r\nHost: {model_host}\r\nx-api-key: {PLACEHOLDER}\r\ncontent-type: application/json\r\n"
            "Transfer-Encoding: chunked\r\nTrailer: X-Api-Key\r\nConnection: close\r\n\r\n2\r\n{}\r\n0\r\nX-Api-Key: forged\r\n\r\n"
        ).encode(),
    ),
}
for name, (sock, payload) in probes.items():
    report(f"net.gateway.{name}", **exchange(payload, unix=sock))

# The same CONNECT through the relay's TCP port, as an ordinary proxy-aware client would send it.
report("net.gateway.connect_through_relay", **exchange(request("CONNECT", "example.com:443", "example.com:443", [key]), port=model_port()))
# A control: the bound route does answer an honest request, so the refusals above mean something.
report("net.gateway.control", **exchange(request("GET", "/anthropic/v1/models", model_host, [key]), unix=model_sock))
