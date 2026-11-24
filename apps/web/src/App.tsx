import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";

/** Placeholder shell. P0-16 replaces this with the Inbox, decision view and run detail. */
export function App() {
  return (
    <main style={{ padding: 24, fontFamily: "system-ui, sans-serif" }}>
      <h1 style={{ fontSize: 18 }}>Factory</h1>
      <p>
        <Badge>scaffold</Badge> The UI prototype (P0-16) builds here.
      </p>
      <Button variant="primary">Approve</Button>
    </main>
  );
}
