// These helpers run at the execution site on all three reference transports.
// Keep credentials in the worker. Only non-secret command arguments travel here.
export const supervisor = `
import json, os, pathlib, select, signal, subprocess, sys, threading, time

root, cwd, overrides, env_mode, timeout, input_size, *argv = sys.argv[1:]
root = pathlib.Path(root).resolve(strict=True)
cwd = (root / cwd).resolve(strict=True)
if not cwd.is_relative_to(root):
    sys.exit("Working directory escapes sandbox workspace")
env = json.loads(overrides)
if env_mode == "merge":
    env = {**os.environ, "HOME": str(root), **env}
deadline = time.monotonic() + float(timeout) if timeout else None

# Read exactly the initial frame, leaving any queued control bytes untouched.
payload = bytearray()
size = int(input_size)
while len(payload) < size:
    chunk = os.read(0, min(size - len(payload), 65536))
    if not chunk:
        sys.exit(253)
    payload.extend(chunk)

try:
    proc = subprocess.Popen(argv, cwd=cwd, env=env,
                            stdin=subprocess.PIPE if payload or size == -1 else subprocess.DEVNULL,
                            start_new_session=True)
except FileNotFoundError:
    sys.exit(127)
except PermissionError:
    sys.exit(126)

def signal_group(signum):
    try:
        os.killpg(proc.pid, signum)
    except ProcessLookupError:
        pass

def disconnected(_signum, _frame):
    sys.exit(253)

signal.signal(signal.SIGHUP, disconnected)
signal.signal(signal.SIGTERM, disconnected)

def write_input():
    try:
        with proc.stdin as dest:
            dest.write(payload)
    except BrokenPipeError:
        pass

signals = {b"I": signal.SIGINT, b"T": signal.SIGTERM, b"K": signal.SIGKILL}
sent = set()
try:
    # A child that never reads stdin must still be interruptible.
    if size == -1:
        import queue
        input_queue = queue.SimpleQueue()
        def forward():
            try:
                while True:
                    proc.stdin.write(input_queue.get())
                    proc.stdin.flush()
            except BrokenPipeError:
                pass
        threading.Thread(target=forward, daemon=True).start()
    if payload:
        threading.Thread(target=write_input, daemon=True).start()
    while True:
        result = proc.poll()
        if result is not None:
            if -result in sent:
                sys.exit(253)
            sys.exit(result if result >= 0 else 128 - result)
        left = deadline - time.monotonic() if deadline else 0.05
        if left <= 0:
            sys.exit(252)
        readable, _, _ = select.select([0], [], [], min(left, 0.05))
        if readable:
            control = os.read(0, 1)
            if not control:
                sys.exit(253)
            if control == b"X":
                sys.exit(252)
            if control == b"D" and size == -1:
                def read_exact(count):
                    result = bytearray()
                    while len(result) < count:
                        chunk = os.read(0, min(count-len(result), 65536))
                        if not chunk:
                            sys.exit(253)
                        result.extend(chunk)
                    return result
                data = read_exact(int.from_bytes(read_exact(4), "big"))
                # Never block signal handling behind an agent that stops reading.
                input_queue.put(data)
                continue
            signum = signals[control]
            sent.add(signum)
            signal_group(signum)
finally:
    # Also clean up any remaining members of the command's process group.
    signal_group(signal.SIGKILL)
    proc.wait()
`;

export const fileTool = `
import io, json, os, pathlib, shutil, stat, sys, tarfile, tempfile

root, op, name, *args = sys.argv[1:]
root = pathlib.Path(root).resolve(strict=True)
target = (root / name).resolve()
if not target.is_relative_to(root):
    sys.exit("File path escapes sandbox workspace")

def read_exact(count):
    data = bytearray()
    while len(data) < count:
        chunk = os.read(0, min(count - len(data), 65536))
        if not chunk:
            return None
        data.extend(chunk)
    return bytes(data)

class FramedStdin(io.RawIOBase):
    def __init__(self):
        self._left = 0
        self._eof = False

    def readable(self):
        return True

    def readinto(self, buf):
        if self._eof or len(buf) == 0:
            return 0
        while self._left == 0:
            header = read_exact(4)
            if header is None:
                raise EOFError("Incomplete archive stream")
            size = int.from_bytes(header, "big")
            if size == 0:
                self._eof = True
                return 0
            self._left = size
        chunk = os.read(0, min(self._left, len(buf), 65536))
        if not chunk:
            raise EOFError("Incomplete archive stream")
        n = len(chunk)
        buf[:n] = chunk
        self._left -= n
        return n

if op == "read":
    with open(target, "rb", opener=lambda p, f: os.open(p, f | os.O_NONBLOCK)) as src:
        if not stat.S_ISREG(os.fstat(src.fileno()).st_mode):
            sys.exit("Expected a regular file")
        if not args:
            shutil.copyfileobj(src, sys.stdout.buffer)
        else:
            remaining = int(args[0])
            while remaining:
                chunk = src.read(min(remaining, 65536))
                if not chunk:
                    break
                sys.stdout.buffer.write(chunk)
                remaining -= len(chunk)
elif op == "write":
    target.parent.mkdir(parents=True, exist_ok=True)
    remaining = int(args[0])
    if remaining < 0:
        sys.exit("Invalid file transfer size")
    with tempfile.NamedTemporaryFile(dir=target.parent, delete=False) as dest:
        draft = pathlib.Path(dest.name)
        try:
            while remaining:
                chunk = os.read(0, min(remaining, 65536))
                if not chunk:
                    sys.exit("Incomplete file transfer")
                dest.write(chunk)
                remaining -= len(chunk)
            dest.close()
            os.replace(draft, target)
        finally:
            draft.unlink(missing_ok=True)
elif op == "list":
    with os.scandir(target) as entries:
        sys.stdout.write("[")
        for i, entry in enumerate(entries):
            sys.stdout.write(("," if i else "") + json.dumps(entry.name))
        sys.stdout.write("]")
elif op == "put-tar":
    target.mkdir(parents=True, exist_ok=True)
    stream = io.BufferedReader(FramedStdin())
    try:
        with tarfile.open(fileobj=stream, mode="r|*") as archive:
            archive.extractall(target, filter="data")
        while stream.read(65536):
            pass
    except EOFError as err:
        sys.exit(str(err))
elif op == "get-tar":
    if not target.is_dir():
        sys.exit("Tar source must be a directory")
    with tarfile.open(fileobj=sys.stdout.buffer, mode="w|") as archive:
        archive.add(target, arcname=".")
else:
    sys.exit("Unknown file operation")
`;
