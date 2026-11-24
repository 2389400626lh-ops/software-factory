import { readFileSync } from "node:fs";
import { createFileRegistry, fromBinary, fromJson, toJson } from "@bufbuild/protobuf";
import { FileDescriptorSetSchema } from "@bufbuild/protobuf/wkt";

export function protoSupport(path) {
  if (!path) return {};
  const registry = createFileRegistry(fromBinary(FileDescriptorSetSchema, readFileSync(path)));
  return {
    registry,
    readObject({ "@type": url, ...fields }) {
      const name = url.slice(url.lastIndexOf("/") + 1);
      const descriptor = registry.getMessage(name);
      if (!descriptor) throw new Error(`missing descriptor for ${name}`);
      return fromJson(descriptor, fields.value ?? fields, { registry });
    },
    writeObject(value) {
      const { desc, message } = value;
      const body = toJson(desc, message, { registry });
      return {
        objectValue: {
          "@type": `type.googleapis.com/${desc.typeName}`,
          ...(Array.isArray(body) || typeof body !== "object" || body === null
            ? { value: body }
            : body),
        },
      };
    },
  };
}
