/** Identifiers from the trusted provider catalog, after resolving provider-specific aliases. */
export type ModelId = Readonly<{ providerId: string; modelId: string }>;

export function modelKey(model: ModelId) {
  return JSON.stringify([model.providerId, model.modelId]);
}

export function withdrawalCatalog(entries: readonly (ModelId & { aliases?: readonly string[] })[]) {
  const ids = new Map<string, ModelId>();
  for (const { providerId, modelId, aliases = [] } of entries) {
    if (!providerId.trim() || !modelId.trim()) throw Error("missing canonical model");
    const canonical = Object.freeze({ providerId, modelId });
    for (const id of [modelId, ...aliases]) {
      const key = modelKey({ providerId, modelId: id });
      if (!id.trim() || ids.has(key)) throw Error("ambiguous model catalog");
      ids.set(key, canonical);
    }
  }
  return (model: ModelId) => ids.get(modelKey(model));
}
