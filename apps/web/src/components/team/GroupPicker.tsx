/**
 * Insights by group (Wave 4): everyone, or one directory group, whose runs are those whose
 * repository it owned when they finished (`LedgerEntry.groups`, the ledger's `group` parameter).
 */
import { SegmentedControl } from "../ui/segmented-control.tsx";

/** The "Everyone" segment: a value no directory group id takes (ids have no `*`). */
const EVERYONE = "*";

/** Everyone, or one directory group: the runs whose repository that group owned as they finished. */
export function GroupPicker({
  groups,
  value,
  onChange,
}: {
  groups: ReadonlyMap<string, string>;
  value: string;
  onChange: (group: string) => void;
}) {
  const options = [
    { value: EVERYONE, label: "Everyone" },
    ...[...groups].map(([id, name]) => ({ value: id, label: name })),
  ];
  return (
    <div className="sf-row-actions" data-group-picker={value || "all"}>
      <SegmentedControl<string>
        size="sm"
        aria-label="Insights for"
        value={value || EVERYONE}
        onChange={(v) => onChange(v === EVERYONE ? "" : v)}
        options={options}
      />
      <span className="sf-muted">
        {value
          ? "Runs whose repository this group owned when they finished; a run of two groups counts in each."
          : "Every run in the ledger."}
      </span>
    </div>
  );
}
