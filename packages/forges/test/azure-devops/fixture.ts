import type { ClientRequest, IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import { Readable, Writable } from "node:stream";
import { base, gitlabBinding, head, revision } from "../fixture.ts";

type Request = {
  host: string;
  method: string;
  path: string;
  query: URLSearchParams;
  body: Record<string, unknown>;
};
type Reply = { status?: number; headers?: Record<string, string>; body?: unknown };

export function azureFixture(handle: (request: Request) => Reply = () => ({})) {
  const scope = {
    organization: "contoso",
    organizationId: "11111111-1111-1111-1111-111111111111",
    projectId: "22222222-2222-2222-2222-222222222222",
  };
  const binding = {
    ...gitlabBinding,
    origin: "https://dev.azure.com",
    repoId: "33333333-3333-3333-3333-333333333333",
    sourceId: "azure",
  };
  const actor = { id: "44444444-4444-4444-4444-444444444444", displayName: "Ada" };
  const key = { repoId: binding.repoId, number: 7 };
  const pr = (fields: Record<string, unknown> = {}) => ({
    repository: { id: binding.repoId, project: { id: scope.projectId } },
    pullRequestId: key.number,
    status: "active",
    title: "Canonical change",
    description: "Canonical body",
    sourceRefName: "refs/heads/topic",
    targetRefName: "refs/heads/main",
    lastMergeSourceCommit: { commitId: head },
    lastMergeTargetCommit: { commitId: base },
    creationDate: revision,
    createdBy: actor,
    supportsIterations: true,
    ...fields,
  });
  const requests: Request[] = [];
  const transport = {
    lookup: async () => [{ address: "8.8.8.8" }],
    request(options: RequestOptions, respond: (incoming: IncomingMessage) => void) {
      const data: Buffer[] = [];
      const request = new Writable({
        write(chunk: Buffer, _encoding, done) {
          data.push(chunk);
          done();
        },
        final(done) {
          try {
            const url = new URL(options.path ?? "/", "https://fixture.example");
            const entry = {
              host: String(options.servername),
              method: options.method ?? "GET",
              path: url.pathname,
              query: url.searchParams,
              body: data.length ? JSON.parse(Buffer.concat(data).toString()) : {},
            };
            requests.push(entry);
            const reply = handle(entry);
            const input = Readable.from([Buffer.from(JSON.stringify(reply.body ?? {}))]);
            respond(
              Object.assign(input, {
                statusCode: reply.status ?? 200,
                headers: reply.headers ?? {},
              }) as IncomingMessage,
            );
            done();
          } catch (error) {
            done(error as Error);
          }
        },
      });
      return request as unknown as ClientRequest;
    },
  };
  return {
    binding,
    scope,
    key,
    actor,
    pr,
    requests,
    transport,
    options: { binding, scope, credential: () => "test-token-azure" },
  };
}
