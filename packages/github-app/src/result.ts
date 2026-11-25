/** Errors are values at module boundaries (AGENTS.md, code style). */
import { scrubSecrets } from "./http.ts";
export type Result<T, E = GitHubAppError> = Success<T> | Failure<E>;

export interface Success<T> {
  readonly ok: true;
  readonly value: T;
}

export interface Failure<E> {
  readonly ok: false;
  readonly error: E;
}

export function ok<T>(value: T): Success<T> {
  return { ok: true, value };
}

export function fail<E>(error: E): Failure<E> {
  return { ok: false, error };
}

export type GitHubAppErrorCode =
  /** A caller passed a bad option (a malformed URL, an over-long name). */
  | "invalid_options"
  /** The local callback server could not start. */
  | "server_error"
  /** Nobody finished the flow in time. */
  | "timeout"
  /** The caller's AbortSignal fired. */
  | "aborted"
  /** The callback arrived without a `state`. */
  | "missing_state"
  /** The callback's `state` is not the one this flow sent. */
  | "state_mismatch"
  /** The callback had a valid `state` but no usable `code`. */
  | "missing_code"
  /** GitHub answered with an error status. `status` holds it. */
  | "github_error"
  /** GitHub could not be reached. */
  | "network_error"
  /** GitHub answered 2xx with a body we can't use. */
  | "invalid_response"
  /** A private key could not be parsed or imported. */
  | "invalid_private_key"
  /** A credential file or its directory is readable by others. */
  | "insecure_permissions"
  /** No stored app under that name. */
  | "not_found"
  /** A credential file is not one this package wrote. */
  | "invalid_file"
  /** The file system refused an operation. */
  | "io_error";

/**
 * Every error this package returns. `message` is written for a person and
 * never contains a secret, a manifest code or a `state` value.
 */
export interface GitHubAppError {
  readonly code: GitHubAppErrorCode;
  readonly message: string;
  /** The HTTP status, for `github_error`. */
  readonly status?: number;
}

/** Builds an error; credential-shaped text in `message` is redacted as a last line of defence. */
export function appError(
  code: GitHubAppErrorCode,
  message: string,
  status?: number,
): GitHubAppError {
  const safe = scrubSecrets(message);
  return status === undefined ? { code, message: safe } : { code, message: safe, status };
}
