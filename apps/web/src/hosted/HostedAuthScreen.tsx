import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { TextField } from "@/components/ui/text-field";
import type { HostedClient, HostedSessionResponse } from "./client.ts";
import { useHostedAction } from "./context.tsx";

export default function HostedAuthScreen({
  client,
  providers,
  onSignedIn,
}: {
  client: HostedClient;
  providers: HostedSessionResponse["ssoProviders"];
  onSignedIn: () => void;
}) {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [passwordAttempt, setPasswordAttempt] = useState(0);
  const action = useHostedAction();
  const registering = mode === "register";
  return (
    <main className="sf-page sf-hosted-entry">
      <Card className="sf-card">
        <CardHeader>
          <h1 className="ui-crd__title">Factory</h1>
          <p className="ui-crd__desc">Sign in to your hosted workspace.</p>
        </CardHeader>
        <CardContent>
          <SegmentedControl
            aria-label="Account action"
            value={mode}
            options={[
              { value: "login", label: "Sign in" },
              { value: "register", label: "Create account" },
            ]}
            onChange={(next) => {
              if (action.busy) return;
              setMode(next);
              action.clearError();
            }}
          />
          <form
            className="sf-form"
            onSubmit={(e) => {
              e.preventDefault();
              if (action.busy) return;
              const form = e.currentTarget;
              const fields = new FormData(form);
              const body = {
                email: String(fields.get("email")).trim(),
                password: String(fields.get("password")),
              };
              const name = String(fields.get("name") ?? "").trim();
              setPasswordAttempt((count) => count + 1);
              void action.run(async () => {
                if (registering) await client.register({ ...body, name });
                else await client.login(body);
                onSignedIn();
              });
            }}
          >
            {registering && (
              <TextField
                label="Name"
                name="name"
                autoComplete="name"
                disabled={action.busy}
                required
              />
            )}
            <TextField
              label="Email"
              name="email"
              type="email"
              autoComplete="email"
              disabled={action.busy}
              required
            />
            <TextField
              key={`${mode}-${passwordAttempt}`}
              label="Password"
              name="password"
              type="password"
              autoComplete={registering ? "new-password" : "current-password"}
              minLength={8}
              disabled={action.busy}
              required
            />
            {action.error && (
              <p className="sf-hosted-error" role="alert">
                {action.error}
              </p>
            )}
            <Button variant="primary" type="submit" disabled={action.busy}>
              {registering ? "Create account" : "Sign in"}
            </Button>
          </form>
          {providers.length > 0 && (
            <section className="sf-form" aria-label="Single sign-on">
              {providers.map((provider) => (
                <a key={provider.id} className="sf-link" href={provider.startUrl}>
                  Continue with {provider.label}
                </a>
              ))}
            </section>
          )}
        </CardContent>
      </Card>
    </main>
  );
}
