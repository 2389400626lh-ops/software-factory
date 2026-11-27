/**
 * The context record form, in a dialog: create a record, or revise one. A revision names the
 * digest the person read; when someone else changed the record meanwhile the factory refuses it
 * (`stale_revision`), the form says so plainly, keeps what was typed, and saves over the current
 * revision only when the person presses save again after reading it: the screen holds the save
 * (`submitDisabled`) until that revision has loaded and shows.
 */
import type { ContextRecordContent, ContextRecordKind } from "@agentrail/contracts";
import { type ReactNode, useState } from "react";
import type { ContextWrite } from "../../data/client.ts";
import { type ContextDraft, contentOf, KIND_HINT, KIND_LABEL } from "../../model/context.ts";
import { Button } from "../ui/button.tsx";
import { Dialog } from "../ui/dialog.tsx";
import { Select } from "../ui/select.tsx";
import { TagInput } from "../ui/tag-input.tsx";
import { TextArea } from "../ui/text-area.tsx";
import { TextField } from "../ui/text-field.tsx";

export type RecordFormProps = {
  title: string;
  initial: ContextDraft;
  /** The kinds the person may pick (create); a revision keeps its kind */
  kinds?: readonly ContextRecordKind[];
  /** What the form doesn't edit, carried over from the revision it replaces */
  keep?: Pick<ContextRecordContent, "relations" | "runId">;
  /** Shown over the form: the record changed since the person opened it */
  stale?: string | undefined;
  /** With `stale`: the revision that is current now, to read before saving over it */
  current?: ReactNode;
  /** Nothing may be sent yet (after a stale write, until the current revision shows) */
  submitDisabled?: boolean;
  submitLabel: string;
  onSubmit: (kind: ContextRecordKind, content: ContextRecordContent) => Promise<ContextWrite>;
  onClose: () => void;
};

export function RecordForm({
  title,
  initial,
  kinds,
  keep,
  stale,
  current,
  submitDisabled = false,
  submitLabel,
  onSubmit,
  onClose,
}: RecordFormProps) {
  const [d, setD] = useState<ContextDraft>(initial);
  const [error, setError] = useState<string | undefined>(undefined);
  const [saving, setSaving] = useState(false);
  const set = <K extends keyof ContextDraft>(k: K, v: ContextDraft[K]) => {
    setD((x) => ({ ...x, [k]: v }));
    setError(undefined);
  };
  const checked = contentOf(d, keep);

  const save = async () => {
    if (!checked.ok) return setError(checked.error);
    if (submitDisabled) return;
    setSaving(true);
    const r = await onSubmit(d.kind, checked.content);
    setSaving(false);
    if (!r.ok && !r.stale) setError(r.error);
  };

  return (
    <Dialog
      open
      size="lg"
      onOpenChange={(o) => !o && onClose()}
      title={title}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant="primary"
            loading={saving}
            disabled={!checked.ok || submitDisabled}
            onClick={save}
            data-record-save
          >
            {submitLabel}
          </Button>
        </>
      }
    >
      <div className="sf-stack sf-ctx__form" data-record-form>
        {stale ? (
          <p className="sf-ctx__stale" role="alert" data-stale>
            {stale}
          </p>
        ) : null}
        {stale ? current : null}
        {kinds ? (
          <Select
            label="Kind"
            value={d.kind}
            onChange={(v) => set("kind", v as ContextRecordKind)}
            options={kinds.map((k) => ({
              value: k,
              label: KIND_LABEL[k],
              description: KIND_HINT[k],
            }))}
          />
        ) : null}
        <TextField
          label="Title"
          value={d.title}
          onChange={(e) => set("title", e.currentTarget.value)}
          maxLength={200}
        />
        <TextArea
          label="Body"
          hint="Markdown. Agents read this in their prompts."
          value={d.body}
          onChange={(e) => set("body", e.currentTarget.value)}
          minRows={6}
          maxRows={16}
        />
        <Select
          label="Applies to"
          value={d.level}
          onChange={(v) => set("level", v as ContextDraft["level"])}
          options={[
            { value: "team", label: "The whole team" },
            { value: "repository", label: "One repository" },
            { value: "paths", label: "Some paths of one repository" },
          ]}
        />
        {d.level !== "team" ? (
          <TextField
            label="Repository"
            placeholder="owner/name"
            value={d.repository}
            onChange={(e) => set("repository", e.currentTarget.value)}
          />
        ) : null}
        {d.level === "paths" ? (
          <TextArea
            label="Paths"
            hint="Globs relative to the repository root, one per line: billing/**, web/*.ts"
            value={d.paths}
            onChange={(e) => set("paths", e.currentTarget.value)}
            minRows={2}
          />
        ) : null}
        <TagInput label="Tags" optional value={d.tags} onChange={(t) => set("tags", t)} />
        {error ? (
          <p className="sf-ctx__error" role="alert">
            {error}
          </p>
        ) : null}
      </div>
    </Dialog>
  );
}
