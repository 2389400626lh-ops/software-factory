export function assertMetaNoAutonomy(template: { metadata: { name: string }; spec: object }) {
  if (template.metadata.name === "meta.improve" && Object.hasOwn(template.spec, "autonomy"))
    throw new Error("meta.improve requires independent factory CODEOWNERS approval");
}
