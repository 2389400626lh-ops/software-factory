// Translate the published APIs into a reusable evaluator and, where available, a checked type.
const primitive = {
  BOOL: "bool",
  INT64: "int",
  UINT64: "uint",
  DOUBLE: "double",
  STRING: "string",
  BYTES: "bytes",
};

export function celType(type) {
  if (!type || type.dyn || type.typeParam) return "dyn";
  if (type.primitive) return primitive[type.primitive];
  if (type.wrapper) return `wrapper<${primitive[type.wrapper]}>`;
  if (type.messageType) return type.messageType;
  if (type.wellKnown) return type.wellKnown.toLowerCase();
  if ("null" in type) return "null_type";
  if (type.listType) return `list<${celType(type.listType.elemType)}>`;
  if (type.mapType) {
    return `map<${celType(type.mapType.keyType)},${celType(type.mapType.valueType)}>`;
  }
  if ("type" in type) return `type<${celType(type.type)}>`;
  return type.abstractType?.name ?? "unsupported";
}

class Unsupported extends Error {}

export { Unsupported };

const schemaOf = (type) => {
  if (typeof type === "object") {
    if (Array.isArray(type)) return { type: "array", items: schemaOf(type[0]) };
    return {
      type: "object",
      properties: Object.fromEntries(Object.entries(type).map(([k, t]) => [k, schemaOf(t)])),
      additionalProperties: false,
    };
  }
  const types = { int: "integer", double: "number", bool: "boolean", string: "string" };
  return types[type] ? { type: types[type] } : {};
};

function shapeFor(type) {
  if (type?.listType) return [shapeFor(type.listType.elemType)];
  return celType(type);
}

export function variablesOf(test) {
  return Object.fromEntries(
    (test.typeEnv ?? []).filter((d) => d.ident).map((d) => [d.name, shapeFor(d.ident.type)]),
  );
}

export function adapter(id, api, extras) {
  switch (id) {
    case "buf":
      return {
        uint: api.celUint,
        readObject: extras.readObject,
        unwrap(value) {
          if (api.isCelUint(value)) return { uint64Value: String(value.value) };
          if (api.isCelList(value)) return [...value];
          if (api.isCelMap(value)) return new Map(value);
          if (api.isCelType(value)) return { typeValue: value.toString() };
          if (value?.desc && value.message) return extras.writeObject(value);
          return value;
        },
        prepare(expr, _variables, meta) {
          const parsed = api.parse(expr);
          const env = api.celEnv({
            namespace: meta.container,
            registry: extras.registry,
            funcs: meta.suite === "string_ext" ? extras.strings : [],
          });
          const evaluate = api.plan(env, parsed);
          return {
            eval: (bindings) => {
              const value = evaluate(bindings);
              if (api.isCelError(value)) throw new Error(value.message);
              return value;
            },
          };
        },
      };
    case "chrome":
      return {
        int: Number,
        untypedNumbers: true,
        prepare(expr) {
          const syntax = api.parse(expr);
          if (!syntax.isSuccess) throw new Error(syntax.errors.join(", "));
          return { eval: (bindings) => api.evaluate(syntax.cst, bindings) };
        },
      };
    case "jordan":
      return {
        int: Number,
        double: (value) => new api.FloatValue(value),
        unwrap(value) {
          if (!value?.getRawValue) return value;
          switch (value.getType()) {
            case "int":
              return BigInt(value.getRawValue());
            case "uint":
              return { uint64Value: String(value.getRawValue()) };
            case "list":
              return value.value;
            case "google.protobuf.Timestamp":
              return new Date(value.getRawValue());
            default:
              return value.getRawValue();
          }
        },
        prepare(expr, variables, { skipCheck } = {}) {
          const tree = new api.Parser().parse(expr);
          const objects = new Map();
          function declare(type, name) {
            if (Array.isArray(type)) return api.Type.list(declare(type[0], `${name}.item`));
            if (typeof type === "object") {
              objects.set(
                name,
                Object.fromEntries(
                  Object.entries(type).map(([key, field]) => [
                    key,
                    declare(field, `${name}.${key}`),
                  ]),
                ),
              );
              return api.Type.object(name);
            }
            if (["int", "double", "string", "bool", "uint", "bytes"].includes(type)) {
              return api.Type.scalar(type);
            }
            return api.Type.dyn();
          }
          let outputType;
          if (!skipCheck) {
            const checker = new api.Checker({
              fieldType: (type, field) => objects.get(type)?.[field] ?? null,
            });
            const result = checker.check(
              tree,
              Object.fromEntries(
                Object.entries(variables).map(([key, shape]) => [key, declare(shape, key)]),
              ),
            );
            if (result.issues.length) throw new Error(result.issues[0].message);
            outputType = result.type.kind === api.TypeKind.Dyn ? "dyn" : result.type.name;
          }
          return { outputType, eval: (bindings) => api.evaluate(expr, bindings) };
        },
      };
    case "marc":
      return {
        unwrap(value) {
          if (value?.constructor?.name === "UnsignedInteger")
            return { uint64Value: String(value.value) };
          return value;
        },
        prepare(expr, variables, { skipCheck } = {}) {
          const env = new api.Environment({
            unlistedVariablesAreDyn: skipCheck === true,
            enableOptionalTypes: true,
            homogeneousAggregateLiterals: false,
          });
          for (const [name, type] of Object.entries(variables)) {
            if (typeof type === "object" && !Array.isArray(type)) {
              env.registerVariable({
                name,
                schema: Object.fromEntries(
                  Object.entries(type).map(([key, shape]) => [key, typeText(shape)]),
                ),
              });
            } else {
              env.registerVariable(name, typeText(type));
            }
          }
          const evaluate = env.parse(expr);
          if (skipCheck) return { eval: evaluate };
          const checked = evaluate.check();
          if (!checked.valid) throw checked.error;
          return { outputType: checked.type, eval: evaluate };
        },
      };
    case "libdbm":
      return {
        unwrap(value) {
          if (value instanceof api.Timestamp) {
            return {
              objectValue: {
                "@type": "type.googleapis.com/google.protobuf.Timestamp",
                value: String(value),
              },
            };
          }
          if (value instanceof api.Duration) {
            return {
              objectValue: {
                "@type": "type.googleapis.com/google.protobuf.Duration",
                value: String(value),
              },
            };
          }
          return value;
        },
        prepare(expr) {
          const program = new api.CEL().compile(expr);
          return { eval: (bindings) => program.evaluate(bindings) };
        },
      };
    case "telo":
      return {
        uint: api.celUint,
        unwrap(value) {
          if (api.isCelUint(value)) return { uint64Value: String(value.value) };
          if (api.isCelTimestamp(value)) {
            return {
              objectValue: {
                "@type": "type.googleapis.com/google.protobuf.Timestamp",
                value: api.formatTimestamp(value),
              },
            };
          }
          if (api.isCelDuration(value)) {
            return {
              objectValue: {
                "@type": "type.googleapis.com/google.protobuf.Duration",
                value: api.formatDuration(value),
              },
            };
          }
          if (api.isCelTypeValue(value)) return { typeValue: api.typeValueName(value) };
          return value;
        },
        prepare(expr, variables, { skipCheck } = {}) {
          const env = new api.CelEnvironment({ enableOptionalTypes: true });
          for (const [name, type] of Object.entries(variables)) {
            if (typeof type === "object") {
              env.registerVariable(name, { schema: schemaOf(type) });
            } else {
              env.registerVariable(name, type);
            }
          }
          // The public compile API takes the same checked path as check().
          if (skipCheck) throw new Unsupported("no public unchecked evaluator wired");
          const checked = env.check(expr);
          if (!checked.valid) throw new Error(checked.diagnostics[0].message);
          const program = env.compile(expr);
          return { outputType: checked.typeName, eval: (bindings) => program.evaluate(bindings) };
        },
      };
    case "lite":
      return {
        int: Number,
        untypedNumbers: true,
        prepare(expr) {
          const program = api.compileCel(expr);
          return { eval: (bindings) => program.eval(bindings) };
        },
      };
    case "vm":
      return {
        unwrap(value) {
          if (value?.constructor?.name === "Uint64") return { uint64Value: String(value.value) };
          return value;
        },
        prepare(expr, variables, { skipCheck } = {}) {
          const env = new api.Environment();
          if (!skipCheck) {
            for (const [name, type] of Object.entries(variables))
              env.registerVariable(name, typeText(type));
          }
          const bytecode = env.compile(expr);
          return { eval: (bindings) => env.evaluate(bytecode, bindings) };
        },
      };
    case "npm-wasm":
      return {
        int: Number,
        untypedNumbers: true,
        async prepare(expr, variables, { skipCheck } = {}) {
          if (skipCheck) throw new Unsupported("no public unchecked evaluator");
          const env = await api.Env.new({
            variables: Object.entries(variables)
              .map(([name, type]) => [name, typeText(type)])
              .map(([name, type]) => ({ name, type: type.startsWith("list") ? "dyn" : type })),
            options: [api.Options.optionalTypes()],
          });
          try {
            const checked = await env.typecheck(expr);
            const program = await env.compile(expr);
            return {
              outputType: typeof checked.type === "string" ? checked.type : undefined,
              eval: (bindings) => program.eval(bindings),
              dispose: () => program.destroy(),
            };
          } finally {
            env.destroy();
          }
        },
      };
    default:
      throw new Error(`unknown adapter ${id}`);
  }
}

function typeText(shape) {
  if (Array.isArray(shape)) return `list<${typeText(shape[0])}>`;
  if (typeof shape === "object") return "map";
  if (shape === "null_type") return "null";
  if (shape === "timestamp" || shape === "duration") return shape;
  return /^[a-z]+$/.test(shape) ? shape : "dyn";
}
