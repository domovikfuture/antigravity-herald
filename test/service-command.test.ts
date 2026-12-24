import { describe, expect, test } from "bun:test";
import {
  serviceCommandFor,
  sourceServiceCommand,
  standaloneServiceCommand,
} from "../src/service/command";
import { renderLaunchdPlist } from "../src/service/launchd";

// ---------------------------------------------------------------------------
// Service commands
// ---------------------------------------------------------------------------

describe("serviceCommandFor", () => {
  test("sourceServiceCommand runs `bun run <cli> daemon --home <hubHome>`", () => {
    expect(
      sourceServiceCommand("/opt/homebrew/bin/bun", "/repo/src/cli.ts", "/Users/someone/.herald"),
    ).toEqual({
      program: "/opt/homebrew/bin/bun",
      args: ["run", "/repo/src/cli.ts", "daemon", "--home", "/Users/someone/.herald"],
    });
  });

  test("standaloneServiceCommand runs the executable itself with daemon --home", () => {
    expect(standaloneServiceCommand("/usr/local/bin/herald", "/Users/someone/.herald")).toEqual({
      program: "/usr/local/bin/herald",
      args: ["daemon", "--home", "/Users/someone/.herald"],
    });
  });

  test("serviceCommandFor picks the source command for bun and bun-debug execPaths", () => {
    const input = {
      bunPath: "/opt/homebrew/bin/bun",
      cliPath: "/repo/src/cli.ts",
      hubHomeDir: "/Users/someone/.herald",
    };
    const expected = {
      program: "/opt/homebrew/bin/bun",
      args: ["run", "/repo/src/cli.ts", "daemon", "--home", "/Users/someone/.herald"],
    };
    expect(serviceCommandFor({ ...input, execPath: "/opt/homebrew/bin/bun" })).toEqual(expected);
    expect(serviceCommandFor({ ...input, execPath: "/x/bin/bun-debug" })).toEqual(expected);
  });

  test("serviceCommandFor picks the standalone command for a herald executable and ignores bunPath/cliPath", () => {
    const command = serviceCommandFor({
      bunPath: "/garbage/bun",
      cliPath: "/garbage/cli.ts",
      hubHomeDir: "/Users/someone/.herald",
      execPath: "/usr/local/bin/herald",
    });
    expect(command).toEqual({
      program: "/usr/local/bin/herald",
      args: ["daemon", "--home", "/Users/someone/.herald"],
    });
    expect(JSON.stringify(command)).not.toContain("garbage");
  });

  test("serviceCommandFor defaults execPath to process.execPath (bun under the test runner)", () => {
    const command = serviceCommandFor({
      bunPath: "/opt/homebrew/bin/bun",
      cliPath: "/repo/src/cli.ts",
      hubHomeDir: "/Users/someone/.herald",
    });
    expect(command.program).toBe("/opt/homebrew/bin/bun");
    expect(command.args).toEqual(["run", "/repo/src/cli.ts", "daemon", "--home", "/Users/someone/.herald"]);
  });
});

// ---------------------------------------------------------------------------
// renderLaunchdPlist with a ServiceCommand
// ---------------------------------------------------------------------------

const baseOptions = {
  osHomeDir: "/Users/someone",
  hubHomeDir: "/Users/someone/.herald",
  profile: "work",
  nodeBinDir: "/Users/someone/.nvm/versions/node/v24.22.2/bin",
};

/** Collapses every <array>…</array> block down to <array/> so plists can be compared modulo ProgramArguments. */
function stripArrayBlocks(plist: string): string {
  return plist.replace(/<array>[\s\S]*?<\/array>/g, "<array/>");
}

describe("renderLaunchdPlist with a ServiceCommand", () => {
  test("ProgramArguments mirrors the command and the rest equals the source-rendered plist", () => {
    const sourcePlist = renderLaunchdPlist({
      ...baseOptions,
      bunPath: "/opt/homebrew/bin/bun",
      cliScriptPath: "/opt/homebrew/lib/herald/src/cli.ts",
    });
    const standalonePlist = renderLaunchdPlist({
      ...baseOptions,
      command: { program: "/usr/local/bin/herald", args: ["daemon", "--home", "/Users/someone/.herald"] },
    });

    const expectedBlock = [
      "  <array>",
      "    <string>/usr/local/bin/herald</string>",
      "    <string>daemon</string>",
      "    <string>--home</string>",
      "    <string>/Users/someone/.herald</string>",
      "  </array>",
    ].join("\n");
    expect(standalonePlist).toContain(expectedBlock);
    expect(standalonePlist).not.toContain("<string>run</string>");

    expect(stripArrayBlocks(standalonePlist)).toBe(stripArrayBlocks(sourcePlist));
  });

  test("command arguments are XML-escaped inside ProgramArguments", () => {
    const plist = renderLaunchdPlist({
      ...baseOptions,
      hubHomeDir: "/Users/someone/a&b<c>",
      command: { program: "/usr/local/bin/herald", args: ["daemon", "--home", "/Users/someone/a&b<c>"] },
    });
    const arrayBlock = plist.match(/<array>[\s\S]*?<\/array>/)![0];
    expect(arrayBlock).toContain("    <string>/Users/someone/a&amp;b&lt;c&gt;</string>");
  });

  test("the source-install plist is byte-identical to the previous renderer", () => {
    const plist = renderLaunchdPlist({
      osHomeDir: "/Users/someone",
      hubHomeDir: "/Users/someone/.herald",
      profile: "work",
      bunPath: "/opt/homebrew/bin/bun",
      cliScriptPath: "/opt/homebrew/lib/herald/src/cli.ts",
      nodeBinDir: "/Users/someone/.nvm/versions/node/v24.22.2/bin",
    });
    const expected = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.herald.work</string>
  <key>ProgramArguments</key>
  <array>
    <string>/opt/homebrew/bin/bun</string>
    <string>run</string>
    <string>/opt/homebrew/lib/herald/src/cli.ts</string>
    <string>daemon</string>
    <string>--home</string>
    <string>/Users/someone/.herald</string>
  </array>
  <key>WorkingDirectory</key>
  <string>/Users/someone/.herald</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HERALD_HOME</key>
    <string>/Users/someone/.herald</string>
    <key>PATH</key>
    <string>/Users/someone/.nvm/versions/node/v24.22.2/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ProcessType</key>
  <string>Background</string>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>/Users/someone/.herald/logs/daemon.log</string>
  <key>StandardErrorPath</key>
  <string>/Users/someone/.herald/logs/daemon.err.log</string>
</dict>
</plist>
`;
    expect(plist).toBe(expected);
  });
});
