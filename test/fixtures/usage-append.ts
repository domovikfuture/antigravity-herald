// Task 13 step 4 fixture: appends exactly 2 usage events for the id given as
// argv[2] (home dir argv[1]... argv layout: <homeDir> <id>) so the concurrency
// test can spawn several of these processes at once.

import { recordUsage } from "../../src/skills/usage";

const homeDir = process.argv[2] ?? "";
const id = process.argv[3] ?? "";

if (homeDir.length === 0 || id.length === 0) {
  console.error("usage: bun run usage-append.ts <homeDir> <id>");
  process.exit(1);
}

recordUsage(homeDir, { id, type: "view", by: "agent" });
recordUsage(homeDir, { id, type: "patch", by: "agent" });
