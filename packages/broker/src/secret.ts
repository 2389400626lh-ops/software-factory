/**
 * A wrapper for token material (refresh tokens, access tokens) that refuses to
 * leak through the usual accidental channels: string concatenation,
 * `JSON.stringify`, `console.log` and `util.inspect` all print `[redacted]`.
 * The value is only reachable through an explicit `expose()` call, which makes
 * every place that handles the raw secret easy to find in review.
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
    return "[redacted]";
  }

  toJSON(): string {
    return "[redacted]";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return "[redacted]";
  }
}

export function secret(value: string): Secret {
  return new Secret(value);
}
