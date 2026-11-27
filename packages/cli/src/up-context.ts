/**
 * The team context service in `factory up` (P2-38, over P2-28's `@agentrail/context`).
 *
 * | Piece | What |
 * |---|---|
 * | the domain | `contextDomain({ mayWrite })` under `CONTEXT_PREFIX`, composed into the workflow engine beside the run domain and the directory (`workflowEngine`'s `domains`), so one engine writes every stream of the log |
 * | who may write | without a directory, the context domain's own rules (`defaultMayWrite`). With one, a person's write needs the `AccessAction` `accessFor` names, through the directory's `canActAs` on the proof the edge authenticated, against the directory row the command's own transaction read. Agents and the system keep the domain's rules: an agent writes notes and run summaries of its own run |
 * | reads | one `contextReader` per process, folded from the store, shared by everything that reads context (the API now; the factory MCP and agent stages later) |
 * | the replica | the same domain in the replica's engine (`replicaContextDomain`), so it ingests `context:` events, and read-only reads of its copy (`replicaContext`) |
 *
 * Call `wireContext` before the engine is built, pass `domains` to `workflowEngine`, then
 * `attach(engine.core.handle)` once it exists, and give the server `{ service }`.
 */
import {
  accessFor,
  CONTEXT_PREFIX,
  type ContextCommand,
  type ContextDomainOptions,
  type ContextReader,
  type ContextService,
  contextDomain,
  contextReader,
  contextService,
  defaultMayWrite,
} from "@agentrail/context";
import type { Command, Domain, Handled } from "@agentrail/core";
import {
  type DirectoryAuthentication,
  type DirectorySnapshot,
  directoryView,
} from "@agentrail/directory";
import type { EventStore } from "@agentrail/store";

type MayWrite = NonNullable<ContextDomainOptions["mayWrite"]>;

/**
 * Who may write context in team mode (the context README's "Who may write"). The directory's row
 * is read from the command's own transaction (`state.directory`, the directory domain's global
 * projection), so a role revoked or a binding moved since the edge authenticated counts.
 *
 * - No directory (solo mode, or before `factory team init`): the domain's own rules.
 * - A person: the domain's own rules too (no reservation in another person's name), and then
 *   `canActAs(proof, actor, accessFor(command, head))`. A write without a proof is refused.
 * - An agent, the system, an effector: the domain's own rules. An agent writes only notes and
 *   run summaries of its own run, and names no record it replaces.
 */
export const teamMayWrite: MayWrite = (command, actor, state) => {
  if (!defaultMayWrite(command, actor, state)) return false;
  const directory = (state as { directory?: DirectorySnapshot | null }).directory;
  if (!directory || actor.kind !== "user") return true;
  const proof = command.authenticatedBy as DirectoryAuthentication | undefined;
  if (typeof proof !== "object" || proof === null || typeof proof.kind !== "string") return false;
  try {
    return directoryView(directory).canActAs(
      proof,
      { kind: "user", id: actor.id },
      accessFor(command, state.contextRecord),
    );
  } catch {
    // A proof the directory can't read proves nothing.
    return false;
  }
};

/** What `workflowEngine`'s `domains` takes. */
export type DomainRoute = {
  prefix: string;
  // biome-ignore lint/suspicious/noExplicitAny: the context domain has its own command and view types.
  domain: Domain<any, any>;
};

export type ContextWiring = {
  /** Pass to `workflowEngine({ domains })`: the context domain under `context:`. */
  domains: readonly DomainRoute[];
  /** The process's one reader of the store's context events. */
  reader: ContextReader;
  /**
   * The service over the engine's `core.handle`, once the engine exists. Called again, it
   * returns the same service.
   */
  attach(handle: (command: Command<ContextCommand>) => Promise<Handled>): ContextService;
};

export function wireContext(input: {
  store: EventStore;
  clock?: () => number;
  /** Default `teamMayWrite`, which falls back to the domain's own rules without a directory. */
  mayWrite?: MayWrite;
}): ContextWiring {
  const clock = input.clock ?? Date.now;
  const reader = contextReader(input.store);
  const domain = contextDomain({ mayWrite: input.mayWrite ?? teamMayWrite });
  let service: ContextService | undefined;
  return {
    domains: [{ prefix: CONTEXT_PREFIX, domain }],
    reader,
    attach(handle) {
      service ??= contextService({ handle, reader, clock });
      return service;
    },
  };
}

/**
 * The context domain in a replica's engine. A replica decides nothing, so its policy is never
 * asked; the domain is there so the replica ingests `context:` events (else `invalid-event`).
 */
export function replicaContextDomain(): DomainRoute {
  return { prefix: CONTEXT_PREFIX, domain: contextDomain() };
}

/** A replica's context reads, over its own copy of the log. Every write is refused. */
export function replicaContext(store: EventStore): ContextService {
  const refuse = async (): Promise<Handled> => ({ ok: false, error: "not-authority" });
  return contextService({ handle: refuse, reader: contextReader(store) });
}
