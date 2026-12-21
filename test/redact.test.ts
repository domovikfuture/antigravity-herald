import { describe, expect, test } from "bun:test";
import { REDACTED, redactSecrets, redactSecretsDeep, secretValuesOf } from "../src/redact";

describe("redactSecrets", () => {
  test("masks secret tokens while leaving normal text intact", () => {
    const out = redactSecrets("err token=123456:ABC-xyz port=47310", ["123456:ABC-xyz"]);
    expect(out).toBe("err token=[REDACTED] port=47310");
  });

  test("masks every occurrence of a secret", () => {
    const out = redactSecrets("a=bot_secret_123 b=bot_secret_123 c=ok", ["bot_secret_123"]);
    expect(out).toBe("a=[REDACTED] b=[REDACTED] c=ok");
  });

  test("masks multiple different secrets", () => {
    const out = redactSecrets("tok=bot_secret_123 id=111 x", ["bot_secret_123", "111"]);
    expect(out).toBe("tok=[REDACTED] id=[REDACTED] x");
  });

  test("applies longest values first so overlapping secrets are fully masked", () => {
    // "111" is a suffix of "tok_111"; longest-first must fully mask the longer value.
    const out = redactSecrets("key=tok_111 and id=111", ["tok_111", "111"]);
    expect(out).toBe(`key=${REDACTED} and id=${REDACTED}`);
    expect(out).not.toContain("111");
  });

  test("escapes regex metacharacters in secret values", () => {
    const out = redactSecrets("s=a.b*c and t=a.b*c", ["a.b*c"]);
    expect(out).toBe(`s=${REDACTED} and t=${REDACTED}`);
  });

  test("handles bot-token-shaped values with dashes and colons", () => {
    const out = redactSecrets("token=123456:ABC-xyz!", ["123456:ABC-xyz"]);
    expect(out).toBe(`token=${REDACTED}!`);
  });

  test("ignores empty and whitespace-only values", () => {
    const out = redactSecrets("keep this  text", ["", "   "]);
    expect(out).toBe("keep this  text");
  });

  test("ignores non-string values", () => {
    // Runtime defensive check: non-string inputs must be ignored, not throw.
    const out = redactSecrets("hello world", [null as unknown as string, 42 as unknown as string, "world"]);
    expect(out).toBe(`hello ${REDACTED}`);
  });

  test("leaves text unchanged when no secret matches", () => {
    const text = "nothing to see here port=47310";
    expect(redactSecrets(text, ["bot_secret_123"])).toBe(text);
    expect(redactSecrets(text, [])).toBe(text);
  });
});

describe("secretValuesOf", () => {
  test("keeps the non-empty values of a secrets record and drops blank ones", () => {
    expect(secretValuesOf({ TELEGRAM_BOT_TOKEN: "123456:ABC-xyz", DAEMON_TOKEN: "tok", EMPTY: "  " })).toEqual([
      "123456:ABC-xyz",
      "tok",
    ]);
    expect(secretValuesOf({})).toEqual([]);
  });
});

describe("redactSecretsDeep", () => {
  test("redacts every string leaf AND object key, rebuilding arrays and objects", () => {
    const out = redactSecretsDeep(
      { plain: 7, flag: true, nil: null, list: ["a tok", { nested: "x tok y" }], "tok-key": "v" },
      ["tok"],
    );
    expect(out).toEqual({
      plain: 7,
      flag: true,
      nil: null,
      list: ["a [REDACTED]", { nested: "x [REDACTED] y" }],
      "[REDACTED]-key": "v",
    });
  });

  test("masks a secret that JSON would escape (a quote inside the value) before serialisation", () => {
    const secret = 'p"q';
    const out = redactSecretsDeep({ command: `echo ${secret}` }, [secret]);
    expect(JSON.stringify(out)).not.toContain(secret);
    expect(JSON.stringify(out)).not.toContain('p\\"q');
    expect((out as { command: string }).command).toBe("echo [REDACTED]");
  });

  test("tolerates circular structures and leaves the input untouched", () => {
    const input: Record<string, unknown> = { a: "tok" };
    input.self = input;
    const out = redactSecretsDeep(input, ["tok"]) as Record<string, unknown>;
    expect(out.a).toBe("[REDACTED]");
    expect(out.self).toBe("[circular]");
    expect(input.a).toBe("tok");
    expect(redactSecretsDeep("just tok", ["tok"])).toBe("just [REDACTED]");
    expect(redactSecretsDeep(42, ["tok"])).toBe(42);
  });
});
