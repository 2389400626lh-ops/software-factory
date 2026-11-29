/** Synthetic Slack Web API, Standard Webhooks receiver, and Web Push service for ADR-0018. */
import { TEAM_API_ROUTES } from "@agentrail/contracts";
import { expect } from "vitest";
import { DEV, TEAM } from "../../../slack/test/fixtures.ts";
import { SLUG } from "../serve-workers/support.ts";
import { receiver } from "./receiver.ts";
import type { Recovery } from "./scenario.ts";

export const paths = {
  webhook: "/webhook",
  web_push: "/push",
  slack: "/api/chat.postMessage",
};
export type Channel = keyof typeof paths;
export const slackDm = "D0FACTORY";

export async function notificationReceiver(socketUrl?: () => string) {
  // Keep the synthetic application server identity through coordinator restarts.
  // A subscription bound to this VAPID public key would reject a rotated key.
  const vapid = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
    "sign",
    "verify",
  ]);
  const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", vapid.publicKey)).toString(
    "base64url",
  );
  const privateKey = Buffer.from(
    JSON.stringify(await crypto.subtle.exportKey("jwk", vapid.privateKey)),
  ).toString("base64url");
  const messages: { ts: string; metadata: unknown }[] = [];
  const sink = await receiver((request) => {
    switch (request.path) {
      case paths.webhook: {
        const event = JSON.parse(request.body.toString());
        const effect =
          event.type === "run.created"
            ? "webhook"
            : event.data.to === "succeeded"
              ? "webhook_succeeded"
              : undefined;
        return {
          effect,
          answer: new Response(null, { status: 204 }),
        };
      }
      case paths.web_push:
        expect(request.headers["content-encoding"]).toBe("aes128gcm");
        expect(request.body.byteLength).toBeGreaterThan(0);
        expect(request.headers.authorization?.endsWith(`, k=${publicKey}`)).toBe(true);
        return { effect: "web_push", answer: new Response(null, { status: 201 }) };
      case "/api/conversations.open":
        expect(JSON.parse(request.body.toString())).toEqual({ users: DEV });
        return { answer: Response.json({ ok: true, channel: { id: slackDm } }) };
      case paths.slack: {
        const { channel, metadata } = JSON.parse(request.body.toString());
        expect(channel).toBe(slackDm);
        expect(metadata?.event_type).toBe("agentrail_factory_delivery");
        expect(typeof metadata?.event_payload?.delivery_key).toBe("string");
        const ts = `${Math.floor(Date.now() / 1000)}.${String(messages.length + 1).padStart(6, "0")}`;
        messages.unshift({ ts, metadata });
        return {
          effect: "slack",
          answer: Response.json({ ok: true, ts, channel }),
        };
      }
      case "/api/conversations.history":
        return { effect: "slack_lookup", answer: Response.json({ ok: true, messages }) };
      case "/api/apps.connections.open":
        return {
          answer: Response.json(
            socketUrl
              ? { ok: true, url: socketUrl() }
              : {
                  ok: false,
                  error: "not_configured",
                },
          ),
        };
      case "/api/chat.update": {
        const { channel, ts, text } = JSON.parse(request.body.toString());
        expect({ channel, ts, text }).toMatchObject({
          channel: slackDm,
          ts: messages[0]?.ts,
          text: expect.stringContaining("Approved by"),
        });
        return {
          effect: "slack_update",
          answer: Response.json({ ok: true, ts, channel }),
        };
      }
      default:
        throw Error(`Unexpected notification request ${request.path}`);
    }
  });
  return {
    ...sink,
    deliveryKeys: () =>
      sink
        .commits("slack")
        .map(
          ({ body }) => JSON.parse(body.toString()).metadata.event_payload.delivery_key as string,
        ),
    messageTs: () => messages[0]?.ts,
    vapidKey: privateKey,
    assertIdenticalWebhookRetries() {
      const calls = sink.commits("webhook");
      const first = calls[0];
      expect(first?.headers["webhook-id"]).toMatch(/^msg_/);
      expect(calls.map(({ headers, body }) => [headers["webhook-id"], body.toString()])).toEqual(
        calls.map(() => [first?.headers["webhook-id"], first?.body.toString()]),
      );
    },
  };
}

export function configureNotifications(sink: Awaited<ReturnType<typeof notificationReceiver>>) {
  return {
    files: {
      "factory.yaml": `# Synthetic fixture for ADR-0018 notification recovery.
apiVersion: factory/v1beta1
kind: Factory
metadata: { name: acme }
spec:
  intake:
    sources:
      - id: issues
        type: github.issue_labeled
        filter: { label: factory, repos: [${SLUG}] }
        workflow: acme.remote
  pools:
    workers: { providers: [{ type: local, isolation: direct }] }
  routing: [{ default: workers }]
  defaults: { runner: default, harness: claude-code }
  integrations:
    slack: { team: ${TEAM} }
    push: { subject: "mailto:test@example.test" }
    webhooks:
      recovery: { url: "https://hooks.example.test/webhook" }
`,
    },
    provider: {
      origin: sink.origin,
      routes: { "slack.com": "", "push.example.test": "", "hooks.example.test": "" },
      secrets: {
        "slack.app_token": "test-token-slack-app",
        "slack.bot_token": "test-token-slack-bot",
        "push.vapid_key": sink.vapidKey,
        "webhook.recovery.secret": `whsec_${Buffer.alloc(32, 1).toString("base64")}`,
      },
    },
    async register(r: Recovery) {
      expect(
        await r.post(TEAM_API_ROUTES.users, {
          kind: "bind_identity",
          id: "tester.owner",
          identity: { kind: "slack", team: TEAM, user: DEV },
        }),
      ).toMatchObject({ ok: true, value: { status: 202 } });
      const keys = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
        "deriveBits",
      ]);
      const publicKey = Buffer.from(await crypto.subtle.exportKey("raw", keys.publicKey));
      expect(
        await r.post(TEAM_API_ROUTES.pushSubscriptions, {
          endpoint: "https://push.example.test/push",
          keys: {
            p256dh: publicKey.toString("base64url"),
            auth: Buffer.alloc(16, 1).toString("base64url"),
          },
        }),
      ).toMatchObject({ ok: true, value: { status: 201 } });
    },
  };
}
