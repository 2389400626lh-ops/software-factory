/**
 * ⌘K: affectUI's CommandMenu in a native modal <dialog> (focus stays inside, Esc closes).
 */
import { useEffect, useMemo, useRef } from "react";
import { type CommandGroup, CommandMenu } from "@/components/ui/command-menu";
import { toast } from "@/components/ui/toaster";
import { useFactory, useMe, usePeople, useRuns } from "@/data/react";
import { usePrefs } from "@/theme/prefs";
import { NAV_ITEMS, type NavPath } from "./Shell";

export function CommandPalette({
  onClose,
  navigate,
}: {
  onClose: () => void;
  navigate: (to: string) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const runs = useRuns();
  const people = usePeople();
  const me = useMe();
  const { controls } = useFactory();
  const { toggleTheme, scope, setScope } = usePrefs();

  useEffect(() => {
    const d = ref.current;
    // No close() in a cleanup: StrictMode's second effect run would fire onClose and shut it at once
    if (d && !d.open) d.showModal();
  }, []);

  const groups = useMemo<CommandGroup[]>(() => {
    const g: CommandGroup[] = [
      {
        id: "suggestions",
        label: "Suggestions",
        commands: [
          { id: "go:/", label: "Go to Needs you", keys: ["G", "I"] },
          { id: "go:/runs", label: "Open the runs board" },
          { id: "theme", label: "Toggle light / dark" },
          { id: "scope", label: scope === "team" ? "Show only mine" : "Show the whole team" },
        ],
      },
      {
        id: "go",
        label: "Go to",
        commands: NAV_ITEMS.map((n) => ({ id: `go:${n.to}`, label: n.label, keywords: n.to })),
      },
      {
        id: "runs",
        label: "Runs",
        commands: (runs.data ?? []).map((r) => ({
          id: `run:${r.id}`,
          label: r.title,
          hint: `${r.template.name} · ${r.state.replace(/_/g, " ")}`,
          keywords: `${r.id} ${r.workItem.ref}`,
        })),
      },
    ];
    if (controls) {
      g.push({
        id: "fixtures",
        label: "Fixtures",
        commands: [
          {
            id: "sim:r_8f2c",
            label: "Simulate: agent pushes a new version of #482",
            keywords: "stale interdiff",
          },
          { id: "sim:r_d41a", label: "Simulate: plan changes for the RDS bump", keywords: "stale" },
          ...[...people.values()]
            .filter((p) => p.kind === "user" && p.id !== me.id)
            .map((p) => ({
              id: `as:${p.id}`,
              label: `Act as ${p.name}`,
              keywords: "switch user identity",
            })),
        ],
      });
    }
    return g;
  }, [runs.data, people, me.id, controls, scope]);

  const run = (id: string) => {
    const [kind, arg] = id.split(/:(.*)/s) as [string, string | undefined];
    if (kind === "go" && arg) return navigate(arg as NavPath);
    if (kind === "run" && arg) return navigate(`/runs/${arg}`);
    if (kind === "theme") toggleTheme();
    if (kind === "scope") setScope(scope === "team" ? "mine" : "team");
    if (kind === "sim" && arg && controls) {
      controls.simulateNewVersion(arg);
      toast.info("New artifact version pushed", {
        description: "Approvals on the old hash are struck out; gates re-run.",
      });
    }
    if (kind === "as" && arg && controls) {
      controls.setActingAs(arg);
      toast(`Acting as ${people.get(arg)?.name ?? arg}`);
    }
    if (kind === "ask") toast("No assistant in the prototype");
    onClose();
  };

  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Esc is handled by the dialog itself; the click is only the backdrop
    <dialog
      ref={ref}
      className="sf-palette"
      aria-label="Command menu"
      onClose={onClose}
      onClick={(e) => {
        if (e.target === ref.current) onClose();
      }}
    >
      <CommandMenu
        groups={groups}
        autoFocus
        onRun={run}
        onClose={onClose}
        placeholder="Search runs, pages and commands…"
      />
    </dialog>
  );
}
