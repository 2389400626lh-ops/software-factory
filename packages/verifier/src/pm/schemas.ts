export const specSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["version", "title", "requirements"],
  properties: {
    version: { type: "integer", const: 1 },
    title: { type: "string", minLength: 1, maxLength: 160, pattern: "\\S" },
    requirements: {
      type: "array",
      minItems: 1,
      maxItems: 100,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "text"],
        properties: {
          id: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$" },
          text: { type: "string", minLength: 1, maxLength: 1000, pattern: "\\S" },
        },
      },
    },
  },
} as const;

export const issueSetSchema = {
  $schema: "https://json-schema.org/draft/2020-12/schema",
  type: "object",
  additionalProperties: false,
  required: ["version", "spec_hash", "issues"],
  properties: {
    version: { type: "integer", const: 1 },
    spec_hash: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
    issues: {
      type: "array",
      minItems: 1,
      maxItems: 10,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["key", "title", "body", "requirement_ids", "depends_on"],
        properties: {
          key: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$" },
          title: { type: "string", minLength: 1, maxLength: 160, pattern: "\\S" },
          body: { type: "string", minLength: 1, maxLength: 4000, pattern: "\\S" },
          requirement_ids: {
            type: "array",
            minItems: 1,
            maxItems: 100,
            items: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$" },
            uniqueItems: true,
          },
          depends_on: {
            type: "array",
            minItems: 0,
            maxItems: 9,
            items: { type: "string", pattern: "^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$" },
            uniqueItems: true,
          },
        },
      },
    },
  },
} as const;
