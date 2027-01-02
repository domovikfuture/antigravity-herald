/** Message of a thrown value (`Error.message`, else `String(value)`). */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Rejects `promise` as soon as `signal` aborts, so a runner that ignores the
 * signal cannot hang the session. An abort rejects with `new Error(message)`.
 * Shared by the reflector, curator, and memory auto-consolidator.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, message = "reflection aborted"): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error(message));
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(new Error(message));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
