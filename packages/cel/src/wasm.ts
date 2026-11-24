import { randomFillSync } from "node:crypto";

// Only the runtime surface used here. The package's TS config targets ES and
// Node APIs, so there is no dependency on browser DOM types.
declare const WebAssembly: {
  Module: new (bytes: Uint8Array) => object;
  Instance: new (module: object, imports: Record<string, object>) => { exports: object };
};

type Memory = { readonly buffer: ArrayBuffer };

type Reactor = {
  memory: Memory;
  _initialize(): void;
  reserve(length: number): number;
  call(): number;
  response(): number;
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const maxRequestBytes = 256 * 1024;

export function openReactor(bytes: Uint8Array) {
  let memory: Memory;
  const view = () => new DataView(memory.buffer);
  const empty = (count: number, size: number) => {
    view().setUint32(count, 0, true);
    view().setUint32(size, 0, true);
    return 0;
  };
  const badDescriptor = () => 8; // WASI EBADF
  // Go's reactor needs runtime initialization, randomness for hash seeds and a
  // monotonic clock for its scheduler. CEL receives none of these as functions.
  // No filesystem, process environment, command-line arguments or stdio.
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes), {
    wasi_snapshot_preview1: {
      args_get: () => 0,
      args_sizes_get: empty,
      environ_get: () => 0,
      environ_sizes_get: empty,
      sched_yield: () => 0,
      proc_exit: (code: number) => {
        throw new Error(`CEL Wasm exited with status ${code}`);
      },
      clock_time_get: (_id: number, _precision: bigint, address: number) => {
        view().setBigUint64(address, process.hrtime.bigint(), true);
        return 0;
      },
      random_get: (address: number, length: number) => {
        randomFillSync(new Uint8Array(memory.buffer, address, length));
        return 0;
      },
      fd_write: badDescriptor,
      fd_read: badDescriptor,
      fd_seek: badDescriptor,
      path_open: badDescriptor,

      fd_close: badDescriptor,
      fd_fdstat_get: badDescriptor,
      fd_fdstat_set_flags: badDescriptor,
      fd_prestat_get: badDescriptor,
      fd_prestat_dir_name: badDescriptor,
      poll_oneoff: () => 52, // WASI ENOSYS
    },
  });
  const wasm = instance.exports as unknown as Reactor;
  memory = wasm.memory;
  wasm._initialize();

  return (request: object): unknown => {
    const json = JSON.stringify(request);
    if (json.length > maxRequestBytes) {
      throw new RangeError("CEL request exceeds 256 KiB");
    }
    const input = encoder.encode(json);
    if (input.length > maxRequestBytes) {
      throw new RangeError("CEL request exceeds 256 KiB");
    }
    const pointer = wasm.reserve(input.length);
    new Uint8Array(memory.buffer, pointer, input.length).set(input);
    const size = wasm.call();
    const output = new Uint8Array(memory.buffer, wasm.response(), size);
    return JSON.parse(decoder.decode(output));
  };
}
