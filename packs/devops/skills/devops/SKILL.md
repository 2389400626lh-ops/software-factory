# Terraform planning

Use the read-only identity for the approved account and workspace. With the approved provider installation and module inventory, run `terraform plan -input=false -out=saved.tfplan`. Send the saved binary to the verifier as a restricted artifact. The verifier derives JSON with `terraform show -json saved.tfplan` and records both SHA-256 digests, base revision, state lineage and serial, account, workspace, and both dependency lock digests. Bind the plan manifest and all three verifier results before requesting human review.

The apply sandbox receives the verified binary at the fixed path `saved.tfplan`. The coordinator installs the digest-pinned floor.rego from this pack at /policy/devops in the verifier. Supply the team's monthly USD budget and the authenticated provider API inventory for the target.
