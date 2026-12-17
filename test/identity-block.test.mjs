// command-center #924, never again: every repo CLAUDE.md opens with who its agent is (KING JOE, 2026-12-17).
// The block must sit in the first 30 lines, under the title, and name the lead, the roles and the lookup.
// Run: node --test test/identity-block.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const head = readFileSync(new URL("../CLAUDE.md", import.meta.url), "utf8").split(/\r?\n/).slice(0, 30).join("\n");
const need = ["PILOT 1", "VULCAN", "LEAD VULCAN", "VICE PRESIDENT", "ARBITER", "RONIN", "WARDEN", "PATHFINDER", "AIDE", "KINGPIN", "look it up first", "team-inbox.mjs who", "rules agent-registry"];
test("CLAUDE.md opens with the identity block (first 30 lines)", () => {
  const missing = need.filter((s) => !head.includes(s));
  assert.deepEqual(missing, [], "identity block missing or not at the top of CLAUDE.md: " + missing.join(", "));
});
