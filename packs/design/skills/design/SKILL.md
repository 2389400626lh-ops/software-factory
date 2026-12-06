---
name: design
description: Prepare and verify matching Figma and Storybook revisions before publication.
---

# Design update

Prepare a versioned Figma branch and a Storybook pull request for the same change. Record the Storybook commit as `storybook_change` and the exact branch and PR coordinates as `revision`. Use the renderer, visual baseline, axe baseline and token registry pins supplied by the project. Keep publication credentials in the effector.

The verifier captures the baseline and candidate story corpus under the same pinned viewport, fonts, browser and fixtures. It measures changed pixels from row-major RGBA8 screenshots at device scale 1. Render manifests use a stable, sorted story order and SHA-256 over the raw screenshot bytes. The visual baseline digest is SHA-256 over the canonical JSON render manifest. The renderer pin hash is SHA-256 over the canonical JSON renderer object. The visual threshold is in basis points per story, so a regression in one story cannot be diluted by unchanged stories.

Scan the same story corpus using the same axe version and configuration. The baseline scan digest is SHA-256 over its canonical JSON. Compare findings by story, rule and ordered selector path. The token registry maps CSS custom-property names to color, spacing or typography. Resolve the full declaration corpus with the trusted style extractor and lint each value against the canonical registry digest.

Review the exact revision artifact and gate evidence before approving publication. A visual diff beyond the workflow threshold requires an eligible designer decision on that exact diff evidence in addition to the publication approval. Figma, Storybook or baseline movement requires fresh evidence and a new publication approval.
