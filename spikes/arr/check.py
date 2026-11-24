"""Exercise ARR's published HTTP API and pinned CLI against the disposable stack."""

import concurrent.futures
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener


BASE = "http://127.0.0.1:56800"
API = BASE + "/api/v1"
HARNESSES = ["claude-code", "codex"]
VERSION = "1.0.0"
NEXT_VERSION = "1.1.0"
MCP_URL = "https://gateway.example.invalid/mcp"
FAKE_PASSWORD = "test-token-local-fixture"
OPENER = build_opener(ProxyHandler({}))


def request(path, *, token=None, body=None, status=200, method=None):
    headers = {"Accept": "application/json"}
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if body is not None:
        headers["Content-Type"] = "application/json"
        body = json.dumps(body).encode()
    req = Request(API + path, data=body, headers=headers, method=method)
    try:
        response = OPENER.open(req, timeout=20)
    except HTTPError as exc:
        response = exc
    with response:
        payload = json.load(response)
        if response.status != status:
            message = payload.get("detail", "") if isinstance(payload, dict) else ""
            # Do not display validation inputs or auth response bodies.
            if not isinstance(message, str) or path.startswith(("/auth", "/admin/users")):
                message = ""
            raise RuntimeError(
                f"{req.get_method()} {path}: HTTP {response.status}, expected {status}. {message}"
            )
        return payload


def token_for(email, password):
    response = request("/auth/token", body={"email": email, "password": password})
    print(f"POST /auth/token ({email}) -> HTTP 200, expires_in={response['expires_in']}s")
    return response["access_token"]


def publish(response, reviewer):
    path = f"/reviews/{response['review_number']}"
    request(f"{path}/submissions", token=reviewer, body={"verdict": "approve"}, status=201)
    published = request(f"{path}/publish", token=reviewer, body={})
    assert published["state"] == "published", published
    print(f"POST {path}/submissions -> 201; POST {path}/publish -> {published['state']}")


def agent_version(description, components, version=VERSION):
    return {
        "version": version,
        "description": description,
        "prompt": f"{description} Record evidence in the task report.",
        "supported_harnesses": HARNESSES,
        "components": components,
    }


def profile(name, namespace, owner, reviewer, *, skill, template, description):
    team = request(
        "/teams",
        token=owner,
        body={"name": namespace, "visibility": "private"},
    )
    assert team["visibility"] == "private"
    common = {
        "description": description,
        "owner": namespace,
        "team_id": team["id"],
        "visibility": "team",
        "version": VERSION,
        "supported_harnesses": HARNESSES,
    }
    request(f"/teams/{team['id']}/members", token=owner, body={
        "email": "reviewer@demo.example", "role": "reviewer",
    })
    components = []
    for kind, route, fields in (
        ("skill", "skills", {
            "name": f"{name}-checklist",
            "task_type": "general",
            "delivery_mode": "registry_direct",
            "skill_md_content": skill,
        }),
        ("mcp", "mcps", {
            "name": f"{name}-gateway",
            "category": "developer-tools",
            "url": MCP_URL,
            "transport": "streamable-http",
            "headers": [{"name": "X-Spike-Setting", "required": False}],
        }),
        ("prompt", "prompts", {
            "name": f"{name}-report",
            "category": "general",
            "template": template,
        }),
    ):
        response = request(f"/{route}/submit", token=owner, body=common | fields)
        print(f"POST /{route}/submit -> HTTP 200 ({namespace}/{fields['name']}@{VERSION})")
        publish(response, reviewer)
        components.append({"component_type": kind, "component_id": response["id"], "version": VERSION})
    agent = request("/agents", token=owner, body={
        **common, **agent_version(description, components), "name": name,
    })
    print(f"POST /agents -> HTTP 200 ({namespace}/{name}@{VERSION})")
    publish(agent, reviewer)
    return f"{namespace}/{name}", agent["id"], components


def cli_pull(cli, home, project, reference, harness, token, *options, expected=0):
    home.mkdir(exist_ok=True)
    project.mkdir(parents=True, exist_ok=True)
    args = [
        "agent", "pull", reference, "--harness", harness, "--scope", "project",
        "--dir", str(project), "--strict", "--no-prompt", "--output", "json", *options,
    ]
    env = {
        "HOME": str(home),
        "PATH": f"{cli.parent / 'bin'}:{Path(sys.executable).parent}:{os.defpath}",
        "OBSERVAL_SERVER_URL": BASE,
        # This local user JWT is obtained fresh and stays in process memory.
        "OBSERVAL_ACCESS_TOKEN": token,
        "CLAUDE_CONFIG_DIR": str(home / ".claude"),
        "CODEX_HOME": str(home / ".codex"),
        "NO_COLOR": "1",
    }
    print(f"$ observal {' '.join(args)}")
    result = subprocess.run([cli, *args], cwd=project, env=env, capture_output=True, text=True, timeout=90)
    payload = json.loads(result.stdout or result.stderr)
    if result.returncode:
        error = payload.get("error", {})
        print(f"exit={result.returncode} {json.dumps(error, sort_keys=True)}")
    else:
        agent = payload["agent"]
        lock = payload["lock"]
        assert lock["status"] == "locked" and not lock["problems"], lock
        print(json.dumps({"exit": 0, "agent": agent, "lock_digest": lock["digest"]}, sort_keys=True))
    assert result.returncode == expected, (result.returncode, expected)
    return payload


def project_files(path):
    return {file.relative_to(path).as_posix(): file.read_bytes()
            for file in path.rglob("*") if file.is_file()}


def stats(label):
    names = ["api", "worker", "lb", "web", "db", "redis", "clickhouse"]
    print(f"$ docker stats --no-stream (Docker CLI memory, {label})")
    print(subprocess.check_output(
        ["docker", "stats", "--no-stream", "--format", "{{.Name}} {{.MemUsage}}",
         *(f"sf-p0-05-{name}" for name in names)], text=True,
    ), end="")


def measure_load(agent_id, token):
    def install_until(stop_at):
        count = 0
        while time.monotonic() < stop_at:
            payload = request(f"/agents/{agent_id}/install", token=token, body={
                "harness": "codex", "options": {"scope": "project"}, "version": VERSION, "strict": True,
            })
            assert payload["lock"]["status"] == "locked"
            count += 1
        return count

    print("POST /agents/{dev-id}/install (4 clients, 8s, strict, codex, pinned 1.0.0)")
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
        end = time.monotonic() + 8
        jobs = [pool.submit(install_until, end) for _ in range(4)]
        time.sleep(2)
        stats("concurrent renders")
        assert time.monotonic() < end, "Loaded sample exceeded the workload window"
        print(f"{sum(job.result() for job in jobs)} successful strict renders")


def main(compose, cli, output):
    scratch = cli.parent
    (scratch / "bin").mkdir(exist_ok=True)
    shutil.copy2(Path(__file__).with_name("claude-stub"), scratch / "bin" / "claude")
    print(subprocess.check_output([cli, "--version"], env={"HOME": str(scratch)}, text=True).strip())
    stats("idle before fixtures")
    admin = token_for("super@demo.example", "test-token-admin")
    for key in ("discovery.delegation_enabled", "usage_ping.enabled"):
        request(f"/admin/settings/{key}", token=admin, body={"value": "false"}, method="PUT")
        print(f"PUT /admin/settings/{key} -> false")
    reviewer = token_for("reviewer@demo.example", "test-token-reviewer")
    owners = {}
    for name in ("dev", "sre"):
        email = f"{name}@example.invalid"
        request("/admin/users", token=admin, body={
            "email": email, "name": f"{name} fixture", "role": "user", "password": FAKE_PASSWORD,
        })
        owners[name] = token_for(email, FAKE_PASSWORD)
    request("/auth/whoami", token="test-token-not-a-jwt", status=401)
    print("GET /auth/whoami with opaque fixture token -> HTTP 401")
    dev_template = "List the behavior change and the tests that cover it."
    sre_template = "Summarize the symptoms, affected services, and next diagnostic step."
    dev, dev_id, dev_components = profile(
        "dev", "spike-dev", owners["dev"], reviewer,
        description="Review a proposed code change.",
        skill="---\nname: dev-checklist\ndescription: Review a change.\n---\n\nRun the focused tests and summarize their output.\n",
        template=dev_template,
    )
    sre, sre_id, sre_components = profile(
        "sre", "spike-sre", owners["sre"], reviewer,
        description="Triage a synthetic service incident.",
        skill="---\nname: sre-checklist\ndescription: Triage a service incident.\n---\n\nRecord the affected service and the observed symptoms.\n",
        template=sre_template,
    )

    for name, reference, agent_id, other, template in (
        ("dev", dev, dev_id, "sre", dev_template), ("sre", sre, sre_id, "dev", sre_template),
    ):
        owner = owners[name]
        outsider = owners[other]
        namespace = reference.split("/")[0]
        listing = request(f"/agents?namespace={namespace}", token=owner)
        assert agent_id in {entry["id"] for entry in listing}
        assert request(f"/agents?namespace={namespace}", token=outsider) == [], "Private profile listed"
        assert request(f"/agents/{agent_id}", token=owner)["id"] == agent_id
        request(f"/agents/{agent_id}", token=outsider, status=404)
        lock_path = f"/agents/{agent_id}/versions/{VERSION}/lock"
        lock = request(lock_path, token=owner)
        request(lock_path, token=outsider, status=404)
        request(f"/agents/{agent_id}/install", token=outsider, status=404, body={
            "harness": "codex", "options": {"scope": "project"}, "version": VERSION, "strict": True,
        })
        print(f"{reference}: owner detail=200 lock=200; {other} list excludes profile, detail=404 lock=404 install=404")
        digests = {part["type"]: part["digest"] for part in lock["components"]}
        assert set(digests) == {"skill", "mcp", "prompt"}
        for harness in HARNESSES:
            home = scratch / f"home-{name}-{harness}"
            stage = output / "rendered" / name / harness
            result = cli_pull(cli, home, stage, reference, harness, owner, "--version", VERSION)
            assert result["agent"]["version"] == VERSION
            assert result["lock"]["digest"] == lock["digest"]
            files = project_files(stage)
            assert "observal.lock" in files
            assert {part["type"]: part["digest"] for part in result["lock"]["components"]} == digests
            assert any(template.encode() in value for value in files.values()), "Prompt missing from render"
            assert all(b"observal-agents" not in value for value in files.values()), "Delegation MCP leaked into render"
            assert any(path.endswith("/SKILL.md") for path in files)
            if harness == "claude-code":
                command_log = home / "claude-mcp.jsonl"
                commands = [json.loads(line) for line in command_log.read_text().splitlines()]
                assert len(commands) == 2 and commands[1][-1] == MCP_URL, commands
                shutil.copyfile(command_log, stage / "claude-mcp-commands.jsonl")
            else:
                assert any(MCP_URL.encode() in value for value in files.values())

    print("Four strict pulls matched the server lock and component digests and rendered the pinned prompt and skill.")
    marker = "test-token-header-fixture"
    with tempfile.TemporaryDirectory(dir=scratch) as trial:
        trial_dir = Path(trial)
        rendered = cli_pull(cli, scratch / "home-header", trial_dir, dev, "codex", owners["dev"],
                            "--version", VERSION, "--header", f"X-Spike-Setting={marker}")
        assert marker not in json.dumps(rendered)
        assert marker in (trial_dir / ".codex/config.toml").read_text()
        print("Synthetic header override reached the rendered Codex config verbatim and was absent from JSON output.")

    newer = request(f"/agents/{dev_id}/versions", token=owners["dev"],
                    body=agent_version("Review a proposed code change and list residual risks.", dev_components, NEXT_VERSION))
    print(f"POST /agents/{dev_id}/versions -> HTTP 200 ({NEXT_VERSION})")
    publish(newer, reviewer)
    old_project = output / "rendered/dev/codex"
    old_files = project_files(old_project)
    locked_project = scratch / "locked"
    locked_project.mkdir()
    shutil.copy2(old_project / "observal.lock", locked_project / "observal.lock")
    re_pull = cli_pull(cli, scratch / "home-lock", locked_project, dev, "codex", owners["dev"])
    assert re_pull["agent"]["version"] == VERSION
    assert re_pull["agent"]["latest_version"] == NEXT_VERSION
    assert re_pull["agent"]["resolved_from"] == "project-lock"
    assert {part["version"] for part in re_pull["lock"]["components"]} == {VERSION}
    assert project_files(locked_project) == old_files
    latest = cli_pull(cli, scratch / "home-latest", scratch / "latest", dev, "codex", owners["dev"])
    assert latest["agent"]["version"] == NEXT_VERSION
    assert latest["lock"]["digest"] != re_pull["lock"]["digest"]
    assert latest["lock"]["components"] == re_pull["lock"]["components"]

    altered_project = scratch / "bad-lock"
    shutil.copytree(old_project, altered_project)
    lockfile = altered_project / "observal.lock"
    altered_lock = json.loads(lockfile.read_bytes())
    altered_lock["agents"][dev]["lock_digest"] = "sha256:" + "0" * 64
    lockfile.write_text(json.dumps(altered_lock))
    before = project_files(altered_project)
    cli_pull(cli, scratch / "home-bad-lock", altered_project, dev, "codex", owners["dev"], expected=6)
    assert project_files(altered_project) == before
    print("Altered local lock digest -> exit 6; staged files unchanged")

    measure_load(dev_id, owners["dev"])

    skill_id = dev_components[0]["component_id"]
    skill_version = request(f"/skills/{skill_id}/versions", token=owners["dev"], body={
        "version": NEXT_VERSION, "description": "Review a change with a newer checklist.",
        "extra": {"skill_md_content": "---\nname: dev-checklist\ndescription: Review a change.\n---\n\nNew checklist.\n"},
    })
    print(f"POST /skills/{skill_id}/versions -> HTTP 200 ({NEXT_VERSION})")
    publish(skill_version, reviewer)
    assert request(f"/skills/{skill_id}/versions/{NEXT_VERSION}", token=owners["dev"])["status"] == "approved"
    locked_project = scratch / "after-skill-release"
    regression = cli_pull(cli, scratch / "home-old-skill", locked_project, dev, "codex",
                          owners["dev"], "--version", VERSION, expected=6)
    assert regression["error"]["message"] == "Server component pin disagrees with the install lock."
    assert not project_files(locked_project)
    print("After skill 1.1.0 approval, the v1.17.1 CLI refused the still-pinned dev Agent 1.0.0 (exit 6).")

    # Corrupt one published prompt in our own database without updating the approved pin.
    # Limit the fixture to the explicit listing and version. The volume is disposable.
    print("$ docker compose exec -T observal-db psql ... (append a marker to the pinned sre prompt)")
    psql = [
        compose, "exec", "-T", "observal-db", "psql", "-X", "-qAt", "-U", "postgres",
        "-d", "observal", "-v", "ON_ERROR_STOP=1", "-v", f"listing={sre_components[2]['component_id']}",
        "-v", f"version={VERSION}",
    ]
    exercise = subprocess.check_output(psql, input="""UPDATE prompt_versions
SET template = template || E'\\nFixture digest drift.\\n'
WHERE listing_id = :'listing' AND version = :'version'
RETURNING version;
""", text=True)
    assert exercise.strip() == VERSION, exercise
    bad_stage = scratch / "tamper"
    conflict = cli_pull(cli, scratch / "home-tamper", bad_stage, sre, "codex", owners["sre"],
                        "--version", VERSION, expected=6)
    assert conflict["error"]["http_status"] == 409
    assert "changed after it was locked" in conflict["error"]["message"], conflict
    assert not project_files(bad_stage), "Strict pull wrote files after rejecting drift"
    print("Stored prompt bytes changed -> exit 6; staging directory empty")
    restored = subprocess.check_output(psql, input="""UPDATE prompt_versions
SET template = left(template, -length(E'\\nFixture digest drift.\\n'))
WHERE listing_id = :'listing' AND version = :'version'
  AND right(template, length(E'\\nFixture digest drift.\\n')) = E'\\nFixture digest drift.\\n'
RETURNING version;
""", text=True)
    assert restored.strip() == VERSION

    print("$ docker compose stop observal-clickhouse")
    subprocess.run([compose, "stop", "observal-clickhouse"], check=True)
    health = json.load(OPENER.open(BASE + "/health", timeout=20))
    print(f"GET /health -> {json.dumps(health, sort_keys=True)}")
    assert health["status"] == "degraded" and health["clickhouse"] == "unreachable"
    cli_pull(cli, scratch / "home-no-ch", scratch / "no-ch", sre, "codex", owners["sre"], "--version", VERSION)

    print("$ docker compose down --volumes")
    subprocess.run([compose, "down", "--volumes"], check=True)
    print("$ docker compose up -d --pull never --wait observal-db observal-redis")
    subprocess.run([compose, "up", "-d", "--pull", "never", "--wait", "--wait-timeout", "60",
                    "observal-db", "observal-redis"], check=True)
    print("$ docker compose run --rm --no-deps --name sf-p0-05-no-ch-init observal-init")
    init = subprocess.run([compose, "run", "--rm", "--no-deps", "--name", "sf-p0-05-no-ch-init", "observal-init"],
                          capture_output=True, text=True, timeout=90)
    assert init.returncode != 0 and "Running ClickHouse migrations" in init.stdout, init.returncode
    print(f"Fresh initialization without ClickHouse -> exit {init.returncode} at ClickHouse migrations")


if __name__ == "__main__":
    main(*(Path(arg).resolve() for arg in sys.argv[1:]))
