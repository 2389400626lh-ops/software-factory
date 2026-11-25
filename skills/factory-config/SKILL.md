---
name: factory-config
description: Author or review .factory YAML and agent Markdown, trace inherited workflow settings, simulate a workflow, and fix diagnostics from the offline factory validator.
---

# Edit the factory definition

Use `factory` from the repository root. In the software-factory source checkout,
`bun packages/cli/src/bin.ts` runs the same commands.

1. Read `.factory/factory.yaml` for intake sources, routing and defaults. For an
   existing workflow, run `factory explain <name>@<version>` and find the file
   that supplies the value. Editing a shared template can affect every workflow
   extending it. For a change confined to one workflow, patch that workflow's
   stage by ID. A plain list replaces the inherited list. Use `{ add: [...],
   remove: [...] }` for a stage list edit that preserves the other items.
2. Edit the source YAML. Reusable gates live in `.factory/gates/<name>.yaml`.
   An inline workflow gate takes precedence over a gate file with the same name.
   Consult the local schema named on the YAML file's first line for allowed
   fields and values. For a new repository, start with `factory init` (the
   agent workflow) or `factory init --verify-only` (gates on pull requests only).
   The verify-only pull-request intake matches any listed label **or** author,
   admits bots, and names a single gate-stage workflow.
3. The agent workflow. `factory init` writes `workflows/dev.issue-to-pr.yaml` as
   an overlay on the built-in `dev.issue-to-pr@1` (triage, plan and plan review
   for medium and high risk, implement with gates, a draft pull request, review,
   merge). Keep it an overlay: change only what differs, such as the implement
   stage's `gates` list or a gate's fields in `spec.gates`. Its `version` must
   stay above 1 so it doesn't shadow the template it extends. An issue labelled
   `factory` starts it (the `github.issue_labeled` source in `factory.yaml`).
4. Agents are `.factory/agents/<name>.md`: YAML front matter between `---` lines
   (`name`, `description`, `harness`, `model`, `permissions`, `profile`,
   `tools`, `skills`, `limits`, `max_turns`; the schema is `agent.schema.json`
   in the factory's v1beta1 schemas), then the instructions in Markdown. `name` must equal the file name without `.md`. An agent stage
   runs the agent its `agent:` names, or the one named like its stage id. To
   change what an agent does, edit its instructions; to restore a default agent
   you deleted, run `factory init` again (it never changes a file that exists).
5. Run `factory validate --json` on the whole configuration. For each error in
   `problems`, open `file` at the 1-based `line` and `column`. Use `pointer`
   to identify the field and `keyword`, `params` and `hint` to choose the edit.
   For example, a `required` error names the missing field in
   `params.missingProperty`. A reference error can instead require a change in
   a second file. Whole-file diagnostics may have null locations. Agent
   problems point into the `.md` file's front matter. A `compile-…` code is what
   the workflow engine refuses when it loads the workflow; the message names
   the stage or reference, and an inherited stage is reported at `extends:`.
6. Repeat validation after editing until `ok` is true. Review warnings,
   particularly `extends-unresolved`, which means the local explanation lacks
   its base. Run `factory plan --base HEAD` to review the effective changes from
   the last commit, or use the target branch's base revision for a PR. Check the
   affected workflow names and layers against the requested change.
7. Check the behaviour, not just the syntax, with `factory simulate --title "…"
   --json`: it walks the workflow without running anything and returns the stage
   `path` and the `events`. Add `--scenario <file.yaml>` to script triage's risk,
   gate passes that fail, and each approval's decision (`factory --help` lists
   the fields). For example, after changing a gate list, confirm the gate names
   in the `gate.result_recorded` events; after a risk rule, simulate with the
   label or change that should trigger it and check the `plan` stage runs.
