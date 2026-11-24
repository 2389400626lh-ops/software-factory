interface WireValue {
  nullValue?: "NULL_VALUE";
  boolValue?: boolean;
  stringValue?: string;
  bytesValue?: string;
  int64Value?: string;
  uint64Value?: string;
  doubleValue?: number | "Infinity" | "-Infinity" | "NaN";
  listValue?: { values?: WireValue[] };
  mapValue?: { entries?: { key: WireValue; value: WireValue }[] };
  typeValue?: string;
  objectValue?: { "@type": string; value?: unknown };
}

export type CelValue =
  | null
  | boolean
  | string
  | number
  | bigint
  | Uint8Array
  | CelValue[]
  | ReadonlyMap<CelValue, CelValue>
  | { readonly type: string; readonly value?: unknown };

export function decodeValue(value: WireValue): CelValue {
  if (value.boolValue !== undefined) return value.boolValue;
  if (value.stringValue !== undefined) return value.stringValue;
  if (value.bytesValue !== undefined)
    return new Uint8Array(Buffer.from(value.bytesValue, "base64"));
  if (value.int64Value !== undefined) return BigInt(value.int64Value);
  if (value.uint64Value !== undefined) return BigInt(value.uint64Value);
  if (value.doubleValue !== undefined) return Number(value.doubleValue);
  if (value.listValue) return (value.listValue.values ?? []).map(decodeValue);
  if (value.mapValue) {
    // CEL maps are unordered. Canonicalize the wire entry order for JS iteration.
    const entries = value.mapValue.entries ?? [];
    entries.sort((a, b) => {
      const left = JSON.stringify(a.key);
      const right = JSON.stringify(b.key);
      return left < right ? -1 : Number(left > right);
    });
    return new Map(entries.map(({ key, value }) => [decodeValue(key), decodeValue(value)]));
  }
  if (value.typeValue !== undefined) return { type: value.typeValue };
  if (value.objectValue !== undefined) {
    const { "@type": type, ...fields } = value.objectValue;
    return { type, value: "value" in fields ? fields.value : fields };
  }
  if (value.nullValue !== undefined) return null;
  throw new Error("CEL returned an unsupported value");
}
