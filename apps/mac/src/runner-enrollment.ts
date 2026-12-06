/** Uses the same resolved executable and prefix as the app's engine. */
export function runnerEnrollment(
  command: readonly string[],
  execute: (file: string, args: string[]) => Promise<void>,
) {
  const [file, ...prefix] = command;
  if (!file) throw new Error("Missing factory executable");
  return async (origin: string, token: string) => {
    await execute(file, [...prefix, "runner", "enroll", "--url", origin, "--token", token]);
    await execute(file, [...prefix, "runner", "service", "install"]);
  };
}
