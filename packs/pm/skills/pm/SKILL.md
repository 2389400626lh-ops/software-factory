---
name: pm-spec-to-issues
description: Draft a product specification and decompose it into a traceable issue set.
---

Write the spec as `pm/spec_v1` using the pinned schema. Assign a stable ID to each requirement and use one of these EARS forms.

- The checkout shall show the total.
- When the user adds an item, the checkout shall update the total.
- While payment is pending, the checkout shall disable submission.
- If payment fails, then the checkout shall show the failure reason.
- Where gift wrap is available, the checkout shall display the gift wrap option.

Ask for clarification before publishing a spec with unresolved questions. Draft `pm/issue_set_v1` against the canonical spec hash. Every issue lists its requirement IDs and prerequisite issue keys. Cover each requirement and keep dependency links acyclic. The workflow sends the issue set to product and engineering for approval and publishes the approved set through the tracker effector.

Submit both artifacts as canonical UTF-8 JSON with sorted object keys and compact formatting. Preserve array order so approval binds the exact issue set.
