/** Message of a thrown value (`Error.message`, else `String(value)`). */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
