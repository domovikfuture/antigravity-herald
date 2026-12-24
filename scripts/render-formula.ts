#!/usr/bin/env bun
// Renders the Homebrew formula of one herald release (distribution spec §4.5):
// the version and the sha256 of the four release archives go in, the text of
// Formula/herald.rb comes out on stdout. The formula itself — its install
// layout, its four platform branches, its caveats — lives in
// scripts/herald.rb.tmpl next to this file; this script fills in five values
// and refuses anything that does not look like one of them.
//
//   bun run scripts/render-formula.ts --version <version> \
//     --darwin-arm64 <sha256> --darwin-x64 <sha256> \
//     --linux-arm64 <sha256> --linux-x64 <sha256> > Formula/herald.rb
//
// The release workflow runs it after every Release with the digests it takes
// from the archives the Release carries; by hand it is the fallback for a
// failed `tap` job (README, Publishing a release). Only Node's built-in
// modules are used, so it runs in a checkout before `bun install`.
//
// Exit codes: 0 the formula is on stdout; 2 a usage error — a missing,
// repeated, unknown or valueless flag, a version that is not x.y.z, a digest
// that is not 64 hex characters; 1 the template cannot be read or still
// carries a placeholder after rendering.

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** The four release archives of a Release (release.yml); the formula has one branch for each. */
export const ASSETS = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64"] as const;

export type Asset = (typeof ASSETS)[number];

/** The template, found next to this file wherever the two travel (a checkout, an export). */
export const TEMPLATE_PATH = join(import.meta.dir, "herald.rb.tmpl");

export interface FormulaOptions {
  /** The release version, `x.y.z` without a leading `v`. */
  version: string;
  /** The sha256 of each release archive, lowercase hex. */
  sha256: Record<Asset, string>;
}

/** Every flag, in the order the usage lists them and missing ones are reported. */
const FLAGS = ["version", ...ASSETS] as const;

type Flag = (typeof FLAGS)[number];

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)$/;
const SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;

export const USAGE = [
  "usage: bun run scripts/render-formula.ts --version <version>",
  "         --darwin-arm64 <sha256> --darwin-x64 <sha256>",
  "         --linux-arm64 <sha256> --linux-x64 <sha256> > Formula/herald.rb",
  "",
  "Renders the Homebrew formula of one herald release (scripts/herald.rb.tmpl)",
  "onto stdout from the version (`x.y.z`; a leading `v` is dropped) and the",
  "sha256 of each archive the GitHub Release carries — 64 hex characters each.",
  "",
  "  --help, -h    show this help",
  "",
  "Exit codes: 0 the formula is on stdout, 2 a usage error, 1 the template",
  "could not be rendered.",
].join("\n");

/** A command line the script refuses before it reads anything: reported as `error: …`, exit 2. */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UsageError";
  }
}

/**
 * The five values of the command line: every flag exactly once and with a
 * value, the version shaped `x.y.z` (a leading `v` dropped), each digest 64
 * hex characters (upper case is kept as lower case). Throws a UsageError
 * naming the first problem.
 */
export function parseArguments(argv: readonly string[]): FormulaOptions {
  const values = new Map<Flag, string>();
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index]!;
    const flag = argument.startsWith("--") ? (argument.slice(2) as Flag) : null;
    if (flag === null || !(FLAGS as readonly string[]).includes(flag)) {
      throw new UsageError(`unknown argument "${argument}"`);
    }
    if (values.has(flag)) throw new UsageError(`--${flag} is given twice`);
    const value = argv[index + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`--${flag} needs a value`);
    values.set(flag, value);
    index++;
  }
  for (const flag of FLAGS) {
    if (!values.has(flag)) throw new UsageError(`--${flag} is required`);
  }

  const givenVersion = values.get("version")!;
  if (VERSION_PATTERN.exec(givenVersion) === null) {
    throw new UsageError(`--version must be an x.y.z release (an optional leading v is dropped), got "${givenVersion}"`);
  }
  const sha256 = {} as Record<Asset, string>;
  for (const asset of ASSETS) {
    const digest = values.get(asset)!;
    if (!SHA256_PATTERN.test(digest)) {
      throw new UsageError(`--${asset} must be a sha256 digest (64 hex characters), got "${digest}"`);
    }
    sha256[asset] = digest.toLowerCase();
  }
  return { version: givenVersion.replace(/^v/, ""), sha256 };
}

/** The placeholder the template carries for `name`. */
export function token(name: string): string {
  return `{{${name}}}`;
}

/**
 * The formula: the template with every placeholder replaced by its value.
 * Throws when a placeholder is left — the template and this script disagree
 * on their names — so a half-rendered formula never reaches the tap.
 */
export function renderFormula(options: FormulaOptions, template: string): string {
  const values: Record<string, string> = { version: options.version };
  for (const asset of ASSETS) values[`sha256-${asset}`] = options.sha256[asset];
  let text = template;
  for (const [name, value] of Object.entries(values)) {
    text = text.split(token(name)).join(value);
  }
  const leftover = /\{\{[^{}\n]*\}\}/.exec(text);
  if (leftover !== null) {
    throw new Error(`the template still carries ${leftover[0]} after rendering (scripts/herald.rb.tmpl and this script disagree on their placeholders)`);
  }
  return text;
}

export interface ScriptIO {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
}

/** The script: `--help` prints the usage (exit 0); otherwise the formula for the command line, or the error. */
export function main(argv: readonly string[], io: ScriptIO = { stdout: process.stdout.write.bind(process.stdout), stderr: process.stderr.write.bind(process.stderr) }): number {
  if (argv.includes("--help") || argv.includes("-h")) {
    io.stdout(USAGE + "\n");
    return 0;
  }
  try {
    const options = parseArguments(argv);
    const text = renderFormula(options, readFileSync(TEMPLATE_PATH, "utf8"));
    io.stdout(text.endsWith("\n") ? text : text + "\n");
    return 0;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    if (error instanceof UsageError) {
      io.stderr(`render-formula: error: ${reason}\nrun scripts/render-formula.ts --help for the usage\n`);
      return 2;
    }
    io.stderr(`render-formula: error: ${reason}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(main(process.argv.slice(2)));
}
