import { noCapabilities, SandboxError, type SandboxProvider } from "@agentrail/sandbox";

// Rename this factory and pass credentials to the provider client on the worker.
export function createExampleProvider(_options: { apiKey: string }): SandboxProvider {
  return {
    id: "example",
    capabilities: () => noCapabilities,
    async create(_spec) {
      // Validate the requested features. Resolve the worker's image and choose a
      // workspace root and expiration. If any step after allocation fails,
      // release the instance before propagating a sanitized error.
      //
      // Return a handle with exec (stdout, stderr, exit, kill), files (read,
      // write, list, putTar, getTar), expose, stop and destroy. Advertise optional
      // capabilities individually and cover them in the conformance suite.
      // Exec writes options.stdin and closes child stdin. Support complete
      // environments with envMode: "replace". kill() defaults to SIGTERM.
      // Deliver all signals at the execution site and accept escalation while
      // earlier calls await exit.
      throw new SandboxError("unsupported", "Example sandbox provisioning is unimplemented");
    },
    async list(_labels) {
      // Filter listings by all supplied label pairs and normalize the state.
      throw new SandboxError("unsupported", "Example sandbox listing is unimplemented");
    },
  };
}
