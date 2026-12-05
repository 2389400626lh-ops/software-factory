/** A missing switch starts clear at generation zero. Clearing it also revokes old grants. */
export type GenerationSwitch = { generation: number; enabled: boolean };

export function advanceGeneration(
  current: GenerationSwitch,
  expected: number,
  enabled: boolean,
): GenerationSwitch | undefined {
  if (
    current.generation !== expected ||
    !Number.isSafeInteger(expected) ||
    expected < 0 ||
    !Number.isSafeInteger(expected + 1)
  )
    return;
  return { generation: expected + 1, enabled };
}
