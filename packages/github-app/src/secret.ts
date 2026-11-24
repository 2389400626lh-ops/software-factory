const REDACTED = "[redacted]";

/**
 * A credential (private key, client secret, webhook secret, JWT, manifest
 * code) that refuses to leak through the usual accidental channels: string
 * conversion, `JSON.stringify`, `console.log` and `util.inspect` all print
 * `[redacted]`, and the value lives in a private field that no enumeration,
 * spread or `structuredClone` copies. The value is reachable only through
 * `expose()`, which makes every place that handles it easy to find in review.
 *
 * Same idea as `Secret` in `@agentrail/broker`; kept separate so this package
 * has no dependency on the broker.
 */
export class Secret {
  readonly #value: string;

  constructor(value: string) {
    this.#value = value;
  }

  expose(): string {
    return this.#value;
  }

  toString(): string {
    return REDACTED;
  }

  toJSON(): string {
    return REDACTED;
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return REDACTED;
  }
}

export function secret(value: string): Secret {
  return new Secret(value);
}
