import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";

const HOME = path.resolve("/Users/me");
const ROOT_AB = path.resolve("/a/b");
const ROOT_CD = path.resolve("/c/d");
const ROOT_X = path.resolve("/x");

async function loadWorkspaceRoots() {
  const source = fs.readFileSync(
    new URL("../electron/shared/workspaceRoots.ts", import.meta.url),
    "utf8"
  );
  const transpiled = ts.transpileModule(source, {
    compilerOptions: {
      module: ts.ModuleKind.ES2022,
      target: ts.ScriptTarget.ES2022
    }
  }).outputText;
  return import(
    `data:text/javascript;base64,${Buffer.from(transpiled).toString("base64")}`
  );
}

test("resolveWorkspaceRoots defaults to homedir and dedups/normalizes", async () => {
  const { resolveWorkspaceRoots } = await loadWorkspaceRoots();

  assert.deepEqual(resolveWorkspaceRoots(undefined, HOME), [HOME]);
  assert.deepEqual(resolveWorkspaceRoots([], HOME), [HOME]);
  assert.deepEqual(
    resolveWorkspaceRoots(["/a/b", "/a/b", " /c/d ", "", null, 5], HOME),
    [ROOT_AB, ROOT_CD],
    "trims, dedups, drops invalid entries"
  );
});

test("normalizeRoot expands ~ and maps bare /home to the real homedir on darwin", async () => {
  const { normalizeRoot } = await loadWorkspaceRoots();

  assert.equal(normalizeRoot("~", HOME), HOME);
  assert.equal(normalizeRoot("~/Projects", HOME), path.join(HOME, "Projects"));
  if (process.platform === "darwin") {
    assert.equal(
      normalizeRoot("/home", HOME),
      HOME,
      "macOS /home is not the user home directory"
    );
  }
});

test("isPathWithinRoots allows exact root and nested children only", async () => {
  const { isPathWithinRoots } = await loadWorkspaceRoots();

  assert.ok(isPathWithinRoots(ROOT_AB, [ROOT_AB]), "exact root allowed");
  assert.ok(isPathWithinRoots(path.join(ROOT_AB, "c"), [ROOT_AB]), "nested child allowed");
  assert.ok(
    !isPathWithinRoots(path.resolve("/a/bb"), [ROOT_AB]),
    "sibling prefix without separator must be rejected"
  );
  assert.ok(!isPathWithinRoots(path.resolve("/a/other"), [ROOT_AB]), "sibling dir rejected");
  assert.ok(!isPathWithinRoots(ROOT_X, [ROOT_AB]), "unrelated path rejected");
  assert.ok(isPathWithinRoots(ROOT_AB, [ROOT_X, ROOT_AB]), "matches one of several roots");
});

test("parentWithinRoots clamps at the root boundary", async () => {
  const { parentWithinRoots } = await loadWorkspaceRoots();

  assert.equal(parentWithinRoots(path.join(ROOT_AB, "c"), [ROOT_AB]), ROOT_AB);
  assert.equal(parentWithinRoots(ROOT_AB, [ROOT_AB]), null, "no parent above root");
  assert.equal(parentWithinRoots(path.join(ROOT_X, "y"), [ROOT_AB]), null, "outside roots");
});

test("isPathWithinRoots resolves symlinks before checking containment", async (t) => {
  const { isPathWithinRoots } = await loadWorkspaceRoots();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-roots-"));
  const root = path.join(temp, "root");
  const outside = path.join(temp, "outside");
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  try {
    fs.symlinkSync(outside, path.join(root, "escape"));
  } catch (error) {
    if (error.code === "EPERM") {
      fs.rmSync(temp, { recursive: true, force: true });
      t.skip("symlinks require admin/Developer Mode on Windows");
      return;
    }
    throw error;
  }
  try {
    assert.equal(
      isPathWithinRoots(path.join(root, "escape", "secret.txt"), [root]),
      false,
      "a symlink inside an allowed root must not expose an outside target"
    );
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
});

test("filterPathsWithinRoots drops non-strings, blanks, and out-of-root entries", async (t) => {
  const { filterPathsWithinRoots } = await loadWorkspaceRoots();
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "freebuddy-filter-roots-"));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const allowed = path.join(temp, "allowed");
  const outside = path.join(temp, "outside");
  const inside = path.join(allowed, "project");
  fs.mkdirSync(inside, { recursive: true });
  fs.mkdirSync(outside);

  assert.deepEqual(
    filterPathsWithinRoots([inside, outside, "", "  ", 42, null], [allowed]),
    [inside]
  );
  assert.deepEqual(filterPathsWithinRoots([inside], []), []);
  assert.deepEqual(filterPathsWithinRoots("not-an-array", [allowed]), []);
});
