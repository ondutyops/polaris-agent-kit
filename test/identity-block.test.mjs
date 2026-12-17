// CLAUDE.md opens with who the agent is, and this public repository names no internal agent.
// Run: node --test test/identity-block.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const text = readFileSync(new URL("../CLAUDE.md", import.meta.url), "utf8");
const INTERNAL = /PILOT ?\d|VULCAN|ARBITER|RONIN|WARDEN|PATHFINDER|KING ?JOE|KINGPIN|team-inbox/i;

test("CLAUDE.md opens with who the agent is (first 12 lines)", () => {
  const head = text.split(/\r?\n/).slice(0, 12).join("\n");
  for (const words of ["Who you are here", "maintainer's own agent", "you are a contributor", "CONTRIBUTING.md"]) assert.ok(head.includes(words), "missing at the top of CLAUDE.md: " + words);
});

test("it names no internal agent or tool: this repository is public", () => {
  assert.ok(!INTERNAL.test(text), "internal name in CLAUDE.md: " + (text.match(INTERNAL) || [])[0]);
});
