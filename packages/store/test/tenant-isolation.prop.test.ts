import type { EventEnvelope } from "@agentrail/contracts";
import fc from "fast-check";
import { expect, it } from "vitest";
import {
  type Bucket,
  deriveTeamLockKey,
  journal,
  provisionHostedTeam,
  sideStateTables,
  TenantScopedStore,
} from "../src/index.ts";
import { pgUrl, withHosted } from "./tenant-fixture.ts";

const buckets = [
  "clock",
  "receipt",
  "checkpoint",
  "projection",
  "lease",
  "authority",
  "attempt",
  "effect",
  "orphan",
] as const satisfies readonly Bucket[];
const teamId = "shared";
it("distinguishes tenant and sibling-team lock namespaces", () => {
  fc.assert(
    fc.property(fc.uuid(), fc.uuid(), (left, right) => {
      fc.pre(left !== right);
      const keys = [
        deriveTeamLockKey(left, teamId),
        deriveTeamLockKey(left, "sibling"),
        deriveTeamLockKey(right, teamId),
      ];
      expect(new Set(keys).size).toBe(3);
    }),
  );
});

const operations = fc.array(
  fc.record({
    scope: fc.integer({ min: 0, max: 2 }),
    op: fc.constantFrom("write", "take", "claim", "abort"),
  }),
  { maxLength: 14, minLength: 4 },
);

it.skipIf(!pgUrl)(
  "matches isolated histories on reused connections with identical keys in every table",
  () =>
    withHosted(async ({ store, provision, concurrent }) => {
      const restarted = await TenantScopedStore.open(concurrent);
      await fc.assert(
        fc.asyncProperty(fc.uuid(), fc.uuid(), operations, async (left, right, ops) => {
          fc.pre(left !== right);
          const scopes = [
            { tenantId: left, teamId },
            { tenantId: left, teamId: "sibling" },
            { tenantId: right, teamId },
          ];
          // Keep generated histories isolated even when fast-check shrinks/repeats a UUID.
          const suffix = ++scenario;
          const teams = scopes.map((scope) => ({ ...scope, teamId: `${scope.teamId}-${suffix}` }));
          for (const scope of teams) await provisionHostedTeam(provision, scope);
          const histories: string[][] = [[], [], []];
          const values: (string | undefined)[] = [];
          const steps = [...[0, 1, 2].map((scope) => ({ scope, op: "write" })), ...ops];
          for (const [index, { scope: n, op }] of steps.entries()) {
            const scope = teams[n];
            const history = histories[n];
            if (!scope || !history) throw new Error("invalid model scope");
            const value = `${scope.tenantId}/${scope.teamId}/${index}`;
            const seq = history.length + 1;
            const target = index % 2 ? store : restarted;
            const action = target.transaction(scope, async (tx) => {
              for (const table of sideStateTables) {
                const state = tx.state(table);
                expect(await state.get("same")).toBe(values[n]);
                if (op === "claim")
                  expect(await state.claim("same", value)).toBe(values[n] === undefined);
                else if (op === "take") expect(await state.take("same")).toBe(values[n]);
                else await state.put("same", value);
              }
              for (const bucket of buckets) {
                expect(await tx.get(bucket, "same")).toBe(history.at(-1));
                await tx.put(bucket, "same", value);
              }
              const event: EventEnvelope = {
                id: `writer:${seq}`,
                node: "writer",
                seq,
                hlc: "0",
                type: "test.marked",
                typeVersion: 1,
                stream: "run:same",
                actor: { kind: "system", component: "test" },
                occurredAt: "2020-01-01T00:00:00Z",
                payload: value,
              };
              await tx.append(event);
              expect(
                await journal(tx).append({
                  writer: "writer",
                  seq,
                  chain: String(seq),
                  body: value,
                }),
              ).toBe(seq);
              await tx.enqueue({ kind: "effect", key: String(seq), due: 0, body: value });
              if (op === "abort") throw new Error("rollback marker");
            });
            if (op === "abort") await expect(action).rejects.toThrow("rollback marker");
            else {
              await action;
              history.push(value);
              if (op === "take") values[n] = undefined;
              else if (op !== "claim" || values[n] === undefined) values[n] = value;
            }
          }
          for (const [n, scope] of teams.entries()) {
            const history = histories[n] ?? [];
            await restarted.transaction(scope, async (tx) => {
              expect((await tx.history()).map((r) => r.payload)).toEqual(history);
              expect(
                (await tx.historyPage(1, 2)).map((r) => [Number(r.position), r.event.payload]),
              ).toEqual(history.slice(1, 3).map((v, i) => [i + 2, v]));
              expect((await tx.latest("writer"))?.payload).toBe(history.at(-1));
              expect((await tx.event("writer:1"))?.payload).toBe(history[0]);
              expect((await tx.pending?.())?.map((r) => r.body)).toEqual(history);
              expect((await tx.next("effect", 0))?.body).toBe(history[0]);
              expect((await journal(tx).head())?.position).toBe(history.length);
              for (const bucket of buckets)
                expect(await tx.get(bucket, "same")).toBe(history.at(-1));
              for (const table of sideStateTables)
                expect(await tx.state(table).list(null, 2)).toEqual(
                  values[n] === undefined ? [] : [{ id: "same", value: values[n] }],
                );
            });
          }
        }),
        { numRuns: 10 },
      );
    }),
  60000,
);
let scenario = 0;
