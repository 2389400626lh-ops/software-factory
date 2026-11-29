declare module "tar-stream" {
  import type { Readable, Writable } from "node:stream";

  type Extract = Writable & {
    on(
      event: "entry",
      handler: (header: { name: string; type: string }, stream: Readable, next: () => void) => void,
    ): Extract;
  };
  export function extract(): Extract;
}
