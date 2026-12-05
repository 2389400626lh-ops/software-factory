import { join } from "node:path";
import {
  type FactoryEvent,
  type MobilePushDeviceRegistrationResponse,
  type MobilePushEnvironment,
  parseMobilePushDeviceRegistrationRequest,
  type RunDetailResponse,
  HOSTED_MOBILE_ROUTES as routes,
} from "@agentrail/contracts";
import {
  createApnsDriver,
  createFcmDriver,
  createFileMobileDeviceTokenStore,
  createMobilePushNotifier,
  type MobileDeviceToken,
  type MobileDeviceTokenStore,
  type MobilePushDriver,
  type Notifier,
} from "@agentrail/notify";
import type { CatalogFact } from "@agentrail/server";
import type { EventStore } from "@agentrail/store";
import type { DeviceFamily } from "./mobile-auth.ts";
import { fail, type Workspace } from "./model.ts";

export interface MobilePushOptions {
  tokens?: MobileDeviceTokenStore;
  notifier?: Notifier;
  apns?: Parameters<typeof createApnsDriver>[0];
  fcm?: Parameters<typeof createFcmDriver>[0];
}

export function hostedPush(
  dir: string,
  options: MobilePushOptions = {},
  canSend: (device: MobileDeviceToken) => Promise<boolean>,
) {
  const env = process.env;
  const tokens =
    options.tokens ?? createFileMobileDeviceTokenStore(join(dir, "mobile-push-tokens.json"));
  const configured =
    env.HOSTED_APNS_ALLOWED_ENVIRONMENTS ??
    env.HOSTED_APNS_ENVIRONMENT ??
    (env.NODE_ENV === "production" ? "production" : "sandbox,production");
  const allowedEnvironments = configured.split(",").map((s): MobilePushEnvironment => {
    const name = s.trim();
    if (name !== "sandbox" && name !== "production") throw Error("Invalid push environment");
    return name;
  });
  const apns =
    options.apns ??
    (env.HOSTED_APNS_PRIVATE_KEY &&
    env.HOSTED_APNS_TEAM_ID &&
    env.HOSTED_APNS_KEY_ID &&
    env.HOSTED_APNS_BUNDLE_ID
      ? {
          privateKey: env.HOSTED_APNS_PRIVATE_KEY,
          teamId: env.HOSTED_APNS_TEAM_ID,
          keyId: env.HOSTED_APNS_KEY_ID,
          bundleId: env.HOSTED_APNS_BUNDLE_ID,
        }
      : undefined);
  const fcm =
    options.fcm ??
    (env.HOSTED_FCM_PRIVATE_KEY && env.HOSTED_FCM_CLIENT_EMAIL && env.HOSTED_FCM_PROJECT_ID
      ? {
          privateKey: env.HOSTED_FCM_PRIVATE_KEY,
          clientEmail: env.HOSTED_FCM_CLIENT_EMAIL,
          projectId: env.HOSTED_FCM_PROJECT_ID,
        }
      : undefined);
  // Check live membership, family expiry and token takeover again before each provider attempt.
  function guarded(driver: MobilePushDriver): MobilePushDriver {
    return {
      async send(device, payload, signal) {
        for (let attempt = 0; ; attempt++) {
          if (signal?.aborted || !(await canSend(device))) return { ok: true };
          if (
            !tokens
              .listForUser(device.userId, device.workspaceId)
              .some((row) => row.registrationId === device.registrationId)
          )
            return { ok: true };
          const result = await driver.send(device, payload, signal);
          if (result.ok || !result.retryable || attempt === 2) return result;
          await new Promise((resolve) => setTimeout(resolve, 250 * 4 ** attempt));
        }
      },
    };
  }
  const notifier =
    options.notifier ??
    (apns || fcm
      ? createMobilePushNotifier({
          tokens,
          allowedEnvironments,
          ...(apns && { apns: guarded(createApnsDriver(apns)) }),
          ...(fcm && { fcm: guarded(createFcmDriver(fcm)) }),
        })
      : undefined);

  function device(
    method: string,
    path: string,
    input: unknown,
    family: DeviceFamily,
    workspaceId: string,
  ) {
    if (method === "POST" && path === routes.pushDevices) {
      const data = parseMobilePushDeviceRegistrationRequest(input);
      if (!data) fail(400, "Invalid push registration");
      if (data.deviceId !== family.device.deviceId || data.platform !== family.device.platform)
        fail(403, "Installation does not match device session");
      if (!allowedEnvironments.includes(data.environment))
        fail(400, "Unsupported push environment");
      tokens.register({
        ...data,
        workspaceId,
        userId: family.userId,
        deviceSessionId: family.device.deviceSessionId,
      });
      return Response.json({
        deviceId: data.deviceId,
      } satisfies MobilePushDeviceRegistrationResponse);
    }
    if (method === "DELETE" && path.startsWith(`${routes.pushDevices}/`)) {
      if (path.slice(routes.pushDevices.length + 1) !== family.device.deviceId)
        fail(403, "Installation does not match device session");
      tokens.removeByDevice(family.userId, workspaceId, family.device.deviceId);
      return new Response(null, { status: 204 });
    }
    return fail(404, "Unknown push route");
  }
  return { tokens, notifier, device };
}

type Requested = Extract<FactoryEvent, { type: "approval.requested" }>["payload"];

function eligibleUsers(approval: Pick<Requested, "quorum" | "excluded">) {
  const excluded = new Set(approval.excluded?.filter((p) => p.kind === "user").map((p) => p.id));
  return new Set(
    approval.quorum.flatMap((group) =>
      (group.eligible ?? [])
        .filter((p) => p.kind === "user" && !excluded.has(p.id))
        .map((p) => p.id),
    ),
  );
}

// Read the emitted quorum, so push and the decision endpoint use the same approval.
export async function dispatchRunPush(
  store: EventStore,
  workspace: () => Promise<Workspace>,
  notifier: Notifier,
  facts: CatalogFact[],
  previous: RunDetailResponse,
) {
  const approval = facts.find((f) => f.type === "approval.requested")?.payload as
    | Requested
    | undefined;
  const failed = facts.some(
    (f) => f.type === "run.status_changed" && (f.payload as { to: string }).to === "failed",
  );
  if (!approval && !failed) return;
  const w = await workspace();
  const runId = previous.run.id;
  const reviewers = w.members.filter((m) => m.role !== "viewer");
  const prior = previous.approvals?.at(-1);
  const binding = approval?.bindsTo.find((b) => b.name === "change");
  if (approval && !binding) return;
  const policy = approval ?? prior;
  const eligible = policy ? eligibleUsers(policy) : undefined;
  const requester = previous.workItem?.requester;
  const recipients = reviewers.filter((m) =>
    eligible
      ? eligible.has(m.userId)
      : reviewers.length === 1 || requester?.kind !== "user" || requester.id !== m.userId,
  );
  const receipt = approval
    ? `hosted-push/approval/${approval.approvalId}/${binding?.hash}`
    : `hosted-push/blocked/${runId}`;
  // The store is scoped to w.id. Claim before sending so replay cannot repeat fan-out.
  const claimed = await store.transaction(async (tx) => {
    if (await tx.get("checkpoint", receipt)) return false;
    await tx.put("checkpoint", receipt, "1");
    return true;
  });
  if (!claimed) return;
  await Promise.allSettled(
    recipients.map(async ({ userId }) =>
      notifier.deliver({
        userId,
        workspaceId: w.id,
        runId,
        itemId: approval?.approvalId ?? runId,
        ...(approval ? { kind: "approval", approvalId: approval.approvalId } : { kind: "blocked" }),
      }),
    ),
  );
}
