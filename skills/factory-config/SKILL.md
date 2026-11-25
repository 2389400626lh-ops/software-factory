---
name: factory-config
description: Author or review .factory YAML, trace inherited workflow settings, and fix diagnostics from the offline factory validator.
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
   fields and values. For a new verify-only repository, start with
   `factory init --verify-only`. Its pull-request intake matches any listed
   label **or** author, admits bots, and names a single gate-stage workflow.
3. Run `factory validate --json` on the whole configuration. For each error in
   `problems`, open `file` at the 1-based `line` and `column`. Use `pointer`
   to identify the field and `keyword`, `params` and `hint` to choose the edit.
   For example, a `required` error names the missing field in
   `params.missingProperty`. A reference error can instead require a change in
   a second file. Whole-file diagnostics may have null locations.
4. Repeat validation after editing until `ok` is true. Review warnings,
   particularly `extends-unresolved`, which means the local explanation lacks
   its base. Run `factory plan --base HEAD` to review the effective changes from
   the last commit, or use the target branch's base revision for a PR. Check the
   affected workflow names and layers against the requested change.
