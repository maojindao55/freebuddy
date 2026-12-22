import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  TURN_WRITE_METHODS,
  TURN_WRITE_SCHEMA_PATHS,
  validateTurnWriteParams
} from "../dist-electron/remote/turnWriteParams.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");

function parseBuilderFilesEntries(yaml) {
  const lines = yaml.split(/\r?\n/);
  const entries = [];
  let inFiles = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!inFiles) {
      if (/^files:\s*$/.test(trimmed)) inFiles = true;
      continue;
    }
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    if (/^[A-Za-z0-9_-]+:/.test(rawLine)) break;
    const match = /^\s*-\s+(.+?)\s*$/.exec(rawLine);
    if (match) {
      entries.push(match[1].replace(/^["']|["']$/g, ""));
    }
  }
  return entries;
}

function globToRegExp(pattern) {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, "\0DOUBLE_STAR\0")
    .replace(/\*/g, "[^/]*")
    .replace(/\0DOUBLE_STAR\0/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function matchesBuilderFiles(filePath, patterns) {
  let matched = false;
  for (const rawPattern of patterns) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    if (globToRegExp(pattern).test(filePath)) {
      matched = !negated;
    }
  }
  return matched;
}

test("all turn write schema paths exist and are included in electron-builder.yml files", () => {
  const builderYaml = fs.readFileSync(path.join(REPO_ROOT, "electron-builder.yml"), "utf8");
  const patterns = parseBuilderFilesEntries(builderYaml);
  assert.ok(patterns.length > 0, "Expected files entries in electron-builder.yml");

  for (const relPath of TURN_WRITE_SCHEMA_PATHS) {
    const diskPath = path.join(REPO_ROOT, "protocol/remote/v1", relPath);
    assert.ok(fs.existsSync(diskPath), `Missing schema file on disk: ${diskPath}`);

    const packagePath = `protocol/remote/v1/${relPath}`;
    assert.ok(
      matchesBuilderFiles(packagePath, patterns),
      `Schema ${packagePath} is not matched by electron-builder.yml files`
    );
  }
});

test("every turn write method schema loads and compiles cleanly from dist-electron", () => {
  assert.ok(TURN_WRITE_METHODS.length > 0);
  for (const method of TURN_WRITE_METHODS) {
    const result = validateTurnWriteParams(method, {});
    assert.equal(typeof result, "boolean", `Expected boolean result for ${method}`);
  }
});
