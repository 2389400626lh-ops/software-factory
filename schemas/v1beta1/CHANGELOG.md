# factory/v1beta1 changelog

Changes to the v1beta1 schemas, as ADR-0009 §3 asks. All of these came before the freeze.

## Unreleased (P0-19)

- **Added `ArtifactDecl.schema`** (optional) and the `ArtifactSchema` definition in
  `workflow-template.schema.json`: a closed subset of JSON Schema (`type`, `properties`,
  `items`, `enum`, `required`, `description`) for an artifact's fields. `factory validate`
  types CEL expressions that read an artifact (`plan.touches_iam`) from it. Additive.
- **`LoopStage.until` description:** a loop's progress is read through the loop's id
  (`search.generation`), not a `loop` variable, because `loop` is a reserved word in CEL.
  Description only.
- **Fixtures `factory-routing-no-default` and `factory-routing-rule-no-pool`** read
  `work.riskTier` (the WorkItem field) instead of `work.risk`, so CEL checking doesn't add a
  second mistake to a fixture meant to have one.
