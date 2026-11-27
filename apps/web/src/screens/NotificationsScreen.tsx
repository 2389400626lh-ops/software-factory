/**
 * Notifications (team mode): web push for this browser. When something needs you (an approval, a
 * question, a blocked run of yours), the factory sends this browser a push with the run and the
 * Inbox item, never its text; the notification opens the run here.
 *
 * Push works only in a secure context (HTTPS, or localhost) with a service worker, and on iPhone
 * and iPad only from the home screen. Where it can't work, the screen says why instead of
 * offering a switch that would fail.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { Badge } from "../components/ui/badge.tsx";
import { Button } from "../components/ui/button.tsx";
import { Card, CardContent, CardHeader } from "../components/ui/card.tsx";
import { EmptyState } from "../components/ui/empty-state.tsx";
import { toast } from "../components/ui/toaster.tsx";
import { PUSH_OFF } from "../data/client.ts";
import { useFactory, useNode, useViewer } from "../data/react.tsx";
import { replicaText } from "../model/access.ts";
import {
  browserPushEnv,
  type PushEnv,
  type PushState,
  pushAvailability,
  pushState,
  reconcilePush,
  turnOffPush,
  turnOnPush,
} from "../model/push.ts";

export function NotificationsScreen({
  env: given,
  initial,
}: {
  env?: PushEnv;
  /** The state to show before the first check answers (tests render with it) */
  initial?: PushState;
}) {
  const viewer = useViewer();
  return (
    <div className="sf-page sf-notify">
      <header className="sf-page__head">
        <h1>Notifications</h1>
        <span className="sf-muted">Hear about what needs you without keeping this tab open</span>
      </header>
      {viewer.mode !== "team" ? (
        <EmptyState
          title="This factory runs solo"
          text="Notifications go to the people of a team. “factory team init” on this machine starts one."
          tall
        />
      ) : (
        <PushCard {...(given ? { env: given } : {})} {...(initial ? { initial } : {})} />
      )}
    </div>
  );
}

function PushCard({ env: given, initial }: { env?: PushEnv; initial?: PushState }) {
  const { client } = useFactory();
  const node = useNode();
  const env = useMemo(
    () => given ?? (typeof window === "undefined" ? undefined : browserPushEnv(window)),
    [given],
  );
  const available = env ? pushAvailability(env) : undefined;
  const [state, setState] = useState<PushState | undefined>(initial);
  const [off, setOff] = useState<string | undefined>(undefined);
  const [working, setWorking] = useState(false);
  /** Why the last turn-off failed: still on, until a retry works */
  const [offError, setOffError] = useState<string | undefined>(undefined);

  // On load, the browser's subscription checked with the factory: one it removed is registered
  // again, one made with an older key shows as off (P2-R3c M3), and one the browser couldn't
  // report shows as unknown, its registration kept (R3d M4)
  const refresh = useCallback(() => {
    if (!env) return;
    void reconcilePush(env, client).then(setState, () =>
      pushState(env).then(setState, () => setState({ on: false })),
    );
  }, [env, client]);
  useEffect(refresh, [refresh]);
  // Say plainly when the factory has push off, before anyone presses the switch
  useEffect(() => {
    let alive = true;
    void client.pushKey().then((r) => {
      if (alive) setOff(!r.ok && r.error === PUSH_OFF ? r.error : undefined);
    });
    return () => {
      alive = false;
    };
  }, [client]);

  const replica = node?.role === "replica";
  const reason = !env
    ? "This browser can't take web push notifications."
    : !available?.ok
      ? available?.text
      : (off ?? (replica ? replicaText(node) : undefined));

  const turnOn = async () => {
    if (!env) return;
    setWorking(true);
    const r = await turnOnPush(env, client);
    setWorking(false);
    setOffError(undefined);
    if (r.ok) {
      setState(r.value);
      toast.success("Notifications are on in this browser");
    } else toast.error("Notifications not turned on", { description: r.error });
  };
  const turnOff = async () => {
    if (!env) return;
    setWorking(true);
    const r = await turnOffPush(env, client);
    setWorking(false);
    if (r.ok) {
      setOffError(undefined);
      setState(r.value);
      toast.success("Notifications are off in this browser");
    } else {
      // Show what the browser says now, not what was hoped for; turning off again retries
      toast.error("Notifications not turned off", { description: r.error });
      setOffError(r.error);
      if (env) void pushState(env).then(setState, () => {});
    }
  };

  return (
    <Card data-push={reason ? (available && !available.ok ? available.reason : "off") : "ready"}>
      <CardHeader
        title="Web push in this browser"
        description="Approvals, questions and blocked runs that need you. Only the run and the kind of item travel; the details stay behind your sign-in."
        titleAs="h2"
        action={
          state?.on ? (
            <Badge tone="success" dot data-push-state="on">
              on
            </Badge>
          ) : state && "unknown" in state ? (
            <Badge tone="warning" dot data-push-state="unknown">
              unknown
            </Badge>
          ) : (
            <Badge tone="neutral" dot data-push-state="off">
              off
            </Badge>
          )
        }
      />
      <CardContent>
        {reason ? (
          <p className="sf-notify__why" data-push-why>
            {reason}
          </p>
        ) : null}
        {state?.note ? (
          <p className="sf-notify__why" data-push-note>
            {state.note}
          </p>
        ) : null}
        {state?.on ? (
          <div className="sf-stack">
            {offError ? (
              <p className="sf-notify__why" role="alert" data-push-off-failed>
                Still on: {offError}
              </p>
            ) : null}
            {state.registrationId === undefined ? (
              <p className="sf-muted">
                This browser is subscribed, but doesn't remember its registration with the factory
                (its storage was cleared). Turning off finds the registration again and removes it,
                then unsubscribes.
              </p>
            ) : null}
            <div>
              <Button variant="secondary" loading={working} onClick={turnOff} data-push-off>
                {offError ? "Try turning off again" : "Turn off in this browser"}
              </Button>
            </div>
          </div>
        ) : state && "unknown" in state && !reason ? (
          // The browser couldn't say: asking again, not subscribing again, is what helps (R3d M4)
          <div>
            <Button variant="secondary" onClick={refresh} data-push-recheck>
              Check again
            </Button>
          </div>
        ) : !reason ? (
          <div>
            <Button variant="primary" loading={working} onClick={turnOn} data-push-on>
              Turn on notifications
            </Button>
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
