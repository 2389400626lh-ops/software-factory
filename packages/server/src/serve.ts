/** The socket side of the server. serve-node.ts and serve-bun.ts implement it; the entry point
 * picks one (ADR-0007: runtime-specific code sits behind an interface with a twin). */
export interface ServeOptions {
  fetch: (request: Request) => Response | Promise<Response>;
  hostname: string;
  /** 0 picks a free port. */
  port: number;
}

export interface Listening {
  hostname: string;
  port: number;
  /** Stops accepting connections and closes the open ones. */
  close(): Promise<void>;
}

export type Serve = (options: ServeOptions) => Promise<Listening>;

/** Thrown by a Serve when the port is taken. */
export class PortInUseError extends Error {
  readonly code = "EADDRINUSE";
  readonly port: number;
  constructor(hostname: string, port: number) {
    super(`port ${port} on ${hostname} is already in use`);
    this.port = port;
  }
}
