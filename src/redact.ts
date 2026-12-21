export const REDACTED = "[REDACTED]";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Replace EVERY occurrence of each secret value in `text` with "[REDACTED]".
 *
 * - Empty / whitespace-only values are skipped.
 * - Non-string values are ignored (defensive: callers may pass untyped arrays).
 * - Regex metacharacters in values are escaped, so values like
 *   `123456:ABC-xyz` or `a.b*c` never throw and always match literally.
 * - Values are applied LONGEST first, so overlapping secrets are fully masked
 *   (e.g. masking "tok_111" before "111" cannot leave a partial leak).
 */
export function redactSecrets(text: string, secretValues: string[]): string {
  let out = text;
  const values = secretValues
    .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
    .sort((a, b) => b.length - a.length);
  for (const value of values) {
    out = out.replace(new RegExp(escapeRegExp(value), "g"), REDACTED);
  }
  return out;
}

/** Non-empty secret values of a `{ KEY: value }` record (what redactSecrets expects). */
export function secretValuesOf(secrets: Record<string, string>): string[] {
  return Object.values(secrets).filter((value) => value.trim().length > 0);
}

/**
 * Deep variant of redactSecrets for arbitrary JSON-like values: every string
 * leaf AND every object key is redacted, arrays and objects are rebuilt, other
 * primitives pass through. Circular structures are tolerated ("[circular]").
 * Used before serialisation so a secret containing a character that JSON
 * escapes (`"`, `\`, a newline) is masked even though its serialised form
 * differs from the raw value.
 *
 * `seen` is never cleared on the way back up, so a non-cyclic object that is
 * referenced twice (a DAG) renders its second reference as "[circular]". That
 * is a fidelity loss in display-only output (tool-call payloads), never a
 * leak, and it keeps the walk linear.
 */
export function redactSecretsDeep(value: unknown, secretValues: string[], seen: WeakSet<object> = new WeakSet()): unknown {
  if (typeof value === "string") return redactSecrets(value, secretValues);
  if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, secretValues, seen));
  if (value !== null && typeof value === "object") {
    if (seen.has(value)) return "[circular]";
    seen.add(value);
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[redactSecrets(key, secretValues)] = redactSecretsDeep(item, secretValues, seen);
    }
    return out;
  }
  return value;
}
