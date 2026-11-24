// These helpers run at the execution site on all three reference transports.
// Keep credentials in the worker. Only non-secret command arguments travel here.
export const supervisor = `
import json, os, pathlib, select, signal, subprocess, sys, time

root, cwd, overrides, timeout, *argv = sys.argv[1:]
root = pathlib.Path(root).resolve(strict=True)
cwd = (root / cwd).resolve(strict=True)
if not cwd.is_relative_to(root):
    sys.exit("Working directory escapes sandbox workspace")
env = {**os.environ, "HOME": str(root), **json.loads(overrides)}
deadline = time.monotonic() + float(timeout) if timeout else None
readable, _, _ = select.select([0], [], [], 0)
if readable and not os.read(0, 1):
    sys.exit(253)

try:
    proc = subprocess.Popen(argv, cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                            start_new_session=True)
except FileNotFoundError:
    sys.exit(127)
except PermissionError:
    sys.exit(126)

def kill_group():
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    proc.wait()

def disconnected(_signum, _frame):
    kill_group()
    sys.exit(253)

signal.signal(signal.SIGHUP, disconnected)
signal.signal(signal.SIGTERM, disconnected)

while True:
    result = proc.poll()
    if result is not None:
        # Do not leave background jobs in the command's process group.
        kill_group()
        sys.exit(result if result >= 0 else 128 - result)
    left = deadline - time.monotonic() if deadline else 0.05
    if left <= 0:
        kill_group()
        sys.exit(252)
    readable, _, _ = select.select([0], [], [], min(left, 0.05))
    if readable and not os.read(0, 1):
        kill_group()
        sys.exit(253)
`;

export const fileTool = `
import json, os, pathlib, shutil, sys, tarfile, tempfile

root, op, name, *args = sys.argv[1:]
root = pathlib.Path(root).resolve(strict=True)
target = (root / name).resolve()
if not target.is_relative_to(root):
    sys.exit("File path escapes sandbox workspace")

if op == "read":
    with target.open("rb") as src:
        shutil.copyfileobj(src, sys.stdout.buffer)
elif op == "write":
    target.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as dest:
        draft = pathlib.Path(dest.name)
        try:
            shutil.copyfileobj(sys.stdin.buffer, dest)
            if dest.tell() != int(args[0]):
                sys.exit("Incomplete file transfer")
            dest.close()
            os.replace(draft, target)
        finally:
            draft.unlink(missing_ok=True)
elif op == "list":
    print(json.dumps([p.name for p in target.iterdir()]))
elif op == "put-tar":
    target.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=sys.stdin.buffer, mode="r|*") as archive:
        archive.extractall(target, filter="data")
elif op == "get-tar":
    if not target.is_dir():
        sys.exit("Tar source must be a directory")
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        archive.add(target, arcname=".")
else:
    sys.exit("Unknown file operation")
`;
