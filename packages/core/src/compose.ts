import type { EventEnvelope } from "@agentrail/contracts";
import type { Command, Domain, Json, Views } from "./domain.ts";

// A route's domain has its own command and view types; the composed domain erases them.
// biome-ignore lint/suspicious/noExplicitAny: each member domain narrows what it reads itself.
type AnyDomain = Domain<any, any>;

/**
 * One domain out of several, routed by stream prefix (the longest matching prefix wins), so one
 * engine runs them all on one store (ADR-0013, change 8).
 *
 * - A command, an event, an effect and a timer belong to the domain whose prefix their stream
 *   has. A stream no route matches is refused: `accepts` is false and `decide` throws.
 * - Projections are merged under their own names, which must differ across domains. Each one
 *   folds only its own domain's events, so the domains stay apart.
 * - A decider is given every projection. For another domain's global projection that is its
 *   current row, read in the same transaction as the decision: the run domain can read the
 *   directory this way. Another domain's per-stream projection reads as its initial value.
 */
export function composeDomains(
  routes: readonly { prefix: string; domain: AnyDomain }[],
): Domain<Json, Views> {
  const ordered = [...routes].sort((a, b) => b.prefix.length - a.prefix.length);
  const prefixes = new Set(ordered.map((r) => r.prefix));
  if (prefixes.size !== ordered.length) throw new TypeError("two domains share a stream prefix");
  const of = (stream: string) => ordered.find((r) => stream.startsWith(r.prefix))?.domain;

  const projections: Domain<Json, Views>["projections"] = {};
  for (const { domain } of ordered)
    for (const [name, definition] of Object.entries(
      domain.projections as AnyDomain["projections"],
    )) {
      if (Object.hasOwn(projections, name))
        throw new TypeError(`two domains define the projection "${name}"`);
      projections[name] = {
        ...definition,
        appliesTo: (event: EventEnvelope) =>
          of(event.stream) === domain && definition.appliesTo?.(event) !== false,
      };
    }

  const some = (has: (domain: AnyDomain) => unknown) => ordered.some((r) => has(r.domain));
  return {
    projections,
    decide(command, state, now, leases) {
      const domain = of(command.stream);
      if (!domain) throw new TypeError(`no domain takes commands for stream "${command.stream}"`);
      return domain.decide(command, state, now, leases);
    },
    leasesRead: (command, state) => of(command.stream)?.leasesRead?.(command, state) ?? [],
    intents: (event) => of(event.stream)?.intents?.(event) ?? {},
    ...(some((d) => d.completed)
      ? {
          completed: (effect, result) =>
            of(effect.stream)?.completed?.(effect, result) as Command<Json> | undefined,
          ownsOutcomes(stream) {
            const domain = of(stream);
            return domain?.completed !== undefined && domain.ownsOutcomes?.(stream) !== false;
          },
        }
      : {}),
    fired: (event) => of(event.stream)?.fired?.(event) as Command<Json> | undefined,
    workerCommand: (command) => of(command.stream)?.workerCommand?.(command) ?? false,
    fencedBy: (command, lease) => of(command.stream)?.fencedBy?.(command, lease) ?? false,
    acceptsPeer: (event) => of(event.stream)?.acceptsPeer?.(event) ?? false,
    accepts: (event) => of(event.stream)?.accepts(event) ?? false,
  };
}
