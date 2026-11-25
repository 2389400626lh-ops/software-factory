# .factory/.schemas

The `factory/v1beta1` JSON Schemas for the files in `.factory/`, so an editor completes and
checks them with no network. Written by `factory schemas` (and `factory init`); don't edit
them. After upgrading the factory CLI, run `factory schemas` again; `factory schemas --check`
exits 1 when these copies are out of date.

Each YAML file names its schema in its first line:

    # yaml-language-server: $schema=../.schemas/gate.schema.json

`factory validate` does not read these files. It uses the schemas built into the CLI, and it
also checks what a schema can't: references between files, `extends:` and CEL expressions.
