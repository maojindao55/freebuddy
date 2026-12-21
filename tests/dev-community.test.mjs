import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { parseCommunityFlags, resolveCommunityDataDir } from "../scripts/dev-community.mjs";

test("parseCommunityFlags recognizes --community and --community-reset", () => {
  assert.deepEqual(parseCommunityFlags([]), { communityEnabled: false, communityReset: false });
  assert.deepEqual(parseCommunityFlags(["--community"]), { communityEnabled: true, communityReset: false });
  assert.deepEqual(parseCommunityFlags(["--community-reset"]), { communityEnabled: true, communityReset: true });
  assert.deepEqual(parseCommunityFlags(["--mini-program", "--community"]), { communityEnabled: true, communityReset: false });
});

test("resolveCommunityDataDir stays inside repository root", () => {
  const root = path.resolve("/tmp/freebuddy-repo");
  const dir = resolveCommunityDataDir(root);
  assert.equal(dir, path.join(root, ".local", "dev-community"));
});
