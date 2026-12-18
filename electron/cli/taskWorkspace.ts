import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const MAX_GIT_OUTPUT = 1024 * 1024;
const MAX_PATCH_OUTPUT = 16 * 1024 * 1024;
const MAX_DIFF_PREVIEW_CHARS = 12_000;
const TASK_KEY_PATTERN = /^[a-zA-Z0-9_-]{6,80}$/;

export type TaskWorkspaceMode = "local" | "worktree";

export interface GitWorkspaceInfo {
  isGitRepository: boolean;
  root?: string;
  currentBranch?: string;
  branches: string[];
}

export interface PrepareTaskWorkspaceInput {
  cwd: string;
  mode: TaskWorkspaceMode;
  branch?: string;
  taskKey: string;
}

export interface CreateTaskBranchInput {
  cwd: string;
  name: string;
  startPoint?: string;
}

export interface PullTaskBranchResult {
  info: GitWorkspaceInfo;
  updated: boolean;
  previousHead: string;
  head: string;
}

export interface PreparedTaskWorkspace {
  cwd: string;
  sourceCwd: string;
  mode: TaskWorkspaceMode;
  branch?: string;
  gitRoot?: string;
  worktreeRoot?: string;
  baseCommit?: string;
}

export interface InspectTaskWorktreeResult {
  exists: boolean;
  gitRoot: string;
  committedCount: number;
  changedFiles: Array<{ status: string; path: string }>;
  diffStat: string;
  diffPreview: string;
  truncated: boolean;
  mainRepoClean: boolean;
}

export interface ApplyTaskWorktreeResult {
  appliedFiles: string[];
  cleanedUp: boolean;
  message: string;
}

async function runGit(
  cwd: string,
  args: string[],
  options: { timeout?: number; env?: NodeJS.ProcessEnv } = {}
): Promise<string> {
  const result = await execFileAsync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    maxBuffer: MAX_GIT_OUTPUT,
    windowsHide: true,
    ...options
  });
  return result.stdout.trim();
}

function normalizeDirectory(cwd: string): string {
  const normalized = path.resolve(cwd.trim());
  const stat = fs.statSync(normalized);
  if (!stat.isDirectory()) {
    throw new Error("Task workspace must be a directory");
  }
  try {
    return fs.realpathSync.native(normalized);
  } catch {
    return normalized;
  }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function canonicalizeForBoundaryCheck(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let current = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(current);
      return tail.length > 0 ? path.join(real, ...tail) : real;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

function assertManagedWorktreePath(
  worktreeRoot: string,
  worktreeBaseDir: string
): string {
  const resolvedBase = canonicalizeForBoundaryCheck(worktreeBaseDir);
  const resolvedWorktree = canonicalizeForBoundaryCheck(worktreeRoot);
  if (
    resolvedWorktree === resolvedBase ||
    !isWithin(resolvedBase, resolvedWorktree)
  ) {
    throw new Error("Invalid task worktree path");
  }
  return resolvedWorktree;
}

function worktreeFolderName(sourceRoot: string): string {
  const base = path.basename(sourceRoot).replace(/[^a-zA-Z0-9._-]+/g, "-");
  return base.slice(0, 40) || "workspace";
}

function gitErrorMessage(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  const candidate = error as { stderr?: unknown; message?: unknown };
  const stderr = typeof candidate.stderr === "string" ? candidate.stderr.trim() : "";
  if (stderr) return stderr;
  return typeof candidate.message === "string" ? candidate.message : String(error);
}

export async function inspectTaskWorkspace(cwd: string): Promise<GitWorkspaceInfo> {
  let directory: string;
  try {
    directory = normalizeDirectory(cwd);
  } catch {
    return { isGitRepository: false, branches: [] };
  }

  let root: string;
  try {
    const gitRoot = path.resolve(await runGit(directory, ["rev-parse", "--show-toplevel"]));
    root = fs.realpathSync.native(gitRoot);
  } catch {
    return { isGitRepository: false, branches: [] };
  }

  let currentBranch: string | undefined;
  try {
    currentBranch = await runGit(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  } catch {
    currentBranch = undefined;
  }

  let branches: string[] = [];
  try {
    const output = await runGit(root, [
      "for-each-ref",
      "--format=%(refname:short)",
      "refs/heads"
    ]);
    branches = output
      .split(/\r?\n/)
      .map((entry) => entry.trim())
      .filter(Boolean);
  } catch {
    branches = [];
  }

  branches = Array.from(new Set(branches)).sort((a, b) => {
    if (a === currentBranch) return -1;
    if (b === currentBranch) return 1;
    return a.localeCompare(b);
  });
  if (currentBranch && !branches.includes(currentBranch)) {
    branches.unshift(currentBranch);
  }

  return {
    isGitRepository: true,
    root,
    currentBranch,
    branches
  };
}

export async function createTaskBranch(
  input: CreateTaskBranchInput
): Promise<GitWorkspaceInfo> {
  const sourceCwd = normalizeDirectory(input.cwd);
  const info = await inspectTaskWorkspace(sourceCwd);
  if (!info.isGitRepository || !info.root) {
    throw new Error("Creating a branch requires a Git repository");
  }

  const name = input.name.trim();
  if (!name) {
    throw new Error("Git branch name is required");
  }
  try {
    await runGit(info.root, ["check-ref-format", "--branch", name]);
  } catch {
    throw new Error(`Invalid Git branch name: ${name}`);
  }
  if (info.branches.includes(name)) {
    throw new Error(`Git branch already exists: ${name}`);
  }

  const startPoint = input.startPoint?.trim() || info.currentBranch || "HEAD";
  if (startPoint !== "HEAD" && !info.branches.includes(startPoint)) {
    throw new Error(`Git start branch is unavailable: ${startPoint}`);
  }
  try {
    await runGit(info.root, ["switch", "-c", name, startPoint]);
  } catch (error) {
    throw new Error(`Unable to create Git branch: ${gitErrorMessage(error)}`);
  }

  return inspectTaskWorkspace(sourceCwd);
}

export async function pullTaskBranch(cwd: string): Promise<PullTaskBranchResult> {
  const sourceCwd = normalizeDirectory(cwd);
  const info = await inspectTaskWorkspace(sourceCwd);
  if (!info.isGitRepository || !info.root) {
    throw new Error("Pulling requires a Git repository");
  }
  if (!info.currentBranch) {
    throw new Error("Pulling requires a checked-out branch (HEAD is detached)");
  }
  try {
    await runGit(info.root, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  } catch {
    throw new Error(`Branch ${info.currentBranch} has no upstream to pull from`);
  }

  const previousHead = await runGit(info.root, ["rev-parse", "HEAD"]);
  try {
    // Fast-forward only: never create merge commits or rewrite local work.
    await runGit(info.root, ["pull", "--ff-only"], {
      timeout: 120_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
  } catch (error) {
    throw new Error(`Unable to pull Git branch: ${gitErrorMessage(error)}`);
  }
  const head = await runGit(info.root, ["rev-parse", "HEAD"]);

  return {
    info: await inspectTaskWorkspace(sourceCwd),
    updated: head !== previousHead,
    previousHead,
    head
  };
}

export async function prepareTaskWorkspace(
  input: PrepareTaskWorkspaceInput,
  worktreeBaseDir: string
): Promise<PreparedTaskWorkspace> {
  const sourceCwd = normalizeDirectory(input.cwd);
  const info = await inspectTaskWorkspace(sourceCwd);
  if (!info.isGitRepository || !info.root) {
    if (input.mode === "worktree") {
      throw new Error("Worktree mode requires a Git repository");
    }
    return { cwd: sourceCwd, sourceCwd, mode: "local" };
  }

  const branch = input.branch?.trim() || info.currentBranch;
  if (branch && !info.branches.includes(branch)) {
    throw new Error(`Git branch is unavailable: ${branch}`);
  }

  if (input.mode === "local") {
    if (branch && branch !== info.currentBranch) {
      const dirty = await runGit(info.root, ["status", "--porcelain"]);
      if (dirty) {
        throw new Error("Switching the local branch requires a clean Git workspace");
      }
      try {
        await runGit(info.root, ["switch", branch]);
      } catch (error) {
        throw new Error(`Unable to switch Git branch: ${gitErrorMessage(error)}`);
      }
    }
    return {
      cwd: sourceCwd,
      sourceCwd,
      mode: "local",
      branch,
      gitRoot: info.root
    };
  }

  if (!TASK_KEY_PATTERN.test(input.taskKey)) {
    throw new Error("Invalid task workspace key");
  }
  const startRef = branch || "HEAD";
  const repoKey = createHash("sha256").update(info.root).digest("hex").slice(0, 12);
  const repoDir = `${worktreeFolderName(info.root)}-${repoKey}`;
  const worktreeRoot = path.resolve(worktreeBaseDir, repoDir, input.taskKey);
  const resolvedBase = path.resolve(worktreeBaseDir);
  if (!isWithin(resolvedBase, worktreeRoot)) {
    throw new Error("Invalid task worktree path");
  }
  if (fs.existsSync(worktreeRoot)) {
    throw new Error("Task worktree already exists");
  }
  fs.mkdirSync(path.dirname(worktreeRoot), { recursive: true });

  try {
    await runGit(info.root, ["worktree", "add", "--detach", worktreeRoot, startRef]);
  } catch (error) {
    throw new Error(`Unable to create Git worktree: ${gitErrorMessage(error)}`);
  }

  const relativeCwd = path.relative(info.root, sourceCwd);
  const preparedCwd = path.resolve(worktreeRoot, relativeCwd);
  if (!isWithin(worktreeRoot, preparedCwd) || !fs.existsSync(preparedCwd)) {
    try {
      await runGit(info.root, ["worktree", "remove", "--force", worktreeRoot]);
    } catch {
      // Best effort cleanup; preserve the original error below.
    }
    throw new Error("The selected project folder is unavailable in the new worktree");
  }

  let baseCommit: string | undefined;
  try {
    baseCommit = await runGit(worktreeRoot, ["rev-parse", "HEAD"]);
  } catch {
    baseCommit = undefined;
  }

  return {
    cwd: preparedCwd,
    sourceCwd,
    mode: "worktree",
    branch,
    gitRoot: info.root,
    worktreeRoot,
    ...(baseCommit ? { baseCommit } : {})
  };
}

async function resolveTargetGitRoot(
  sourceCwd?: string,
  storedGitRoot?: string
): Promise<string | undefined> {
  if (storedGitRoot?.trim()) {
    const candidate = canonicalizeForBoundaryCheck(storedGitRoot.trim());
    if (fs.existsSync(candidate)) {
      const info = await inspectTaskWorkspace(candidate);
      if (info.isGitRepository && info.root) return info.root;
    }
  }
  if (sourceCwd?.trim()) {
    const info = await inspectTaskWorkspace(sourceCwd.trim());
    if (info.isGitRepository && info.root) return info.root;
  }
  return undefined;
}

export async function resolveWorktreeBaseCommit(
  worktreeRoot: string,
  gitRoot: string,
  storedBaseCommit?: string
): Promise<string> {
  const candidate = storedBaseCommit?.trim();
  if (candidate) {
    try {
      return await runGit(worktreeRoot, [
        "rev-parse",
        "--verify",
        `${candidate}^{commit}`
      ]);
    } catch {
      // Fall back to merge-base if stored ref is missing.
    }
  }
  try {
    const mainHead = await runGit(gitRoot, ["rev-parse", "HEAD"]);
    const mergeBase = await runGit(worktreeRoot, [
      "merge-base",
      "HEAD",
      mainHead
    ]);
    if (mergeBase) return mergeBase;
  } catch {
    // Fall back to worktree HEAD.
  }
  return runGit(worktreeRoot, ["rev-parse", "HEAD"]);
}

export async function inspectTaskWorktreeChanges(input: {
  worktreeRoot: string;
  sourceCwd: string;
  gitRoot?: string;
  baseCommit?: string;
  worktreeBaseDir: string;
}): Promise<InspectTaskWorktreeResult> {
  const resolvedWorktree = assertManagedWorktreePath(
    input.worktreeRoot,
    input.worktreeBaseDir
  );
  const gitRoot = await resolveTargetGitRoot(input.sourceCwd, input.gitRoot);
  if (!gitRoot) {
    throw new Error("Unable to locate source Git repository");
  }

  const mainRepoStatus = await runGit(gitRoot, ["status", "--porcelain"]);
  const mainRepoClean = mainRepoStatus.length === 0;

  if (!fs.existsSync(resolvedWorktree)) {
    return {
      exists: false,
      gitRoot,
      committedCount: 0,
      changedFiles: [],
      diffStat: "",
      diffPreview: "",
      truncated: false,
      mainRepoClean
    };
  }

  const baseCommit = await resolveWorktreeBaseCommit(
    resolvedWorktree,
    gitRoot,
    input.baseCommit
  );
  const committedRaw = await runGit(resolvedWorktree, [
    "rev-list",
    "--count",
    `${baseCommit}..HEAD`
  ]).catch(() => "0");
  const committedCount = Number.parseInt(committedRaw, 10) || 0;

  const nameStatusRaw = await runGit(resolvedWorktree, [
    "diff",
    "--name-status",
    baseCommit
  ]).catch(() => "");
  const changedFiles: Array<{ status: string; path: string }> = [];
  const seenPaths = new Set<string>();
  for (const line of nameStatusRaw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split("\t");
    if (parts.length < 2) continue;
    const status = parts[0].trim();
    const filePath = parts.slice(1).join(" -> ");
    seenPaths.add(parts[parts.length - 1]);
    changedFiles.push({ status, path: filePath });
  }

  const untrackedRaw = await runGit(resolvedWorktree, [
    "ls-files",
    "--others",
    "--exclude-standard"
  ]).catch(() => "");
  const untrackedFiles = untrackedRaw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const filePath of untrackedFiles) {
    if (!seenPaths.has(filePath)) {
      seenPaths.add(filePath);
      changedFiles.push({ status: "??", path: filePath });
    }
  }

  const trackedStat = await runGit(resolvedWorktree, [
    "diff",
    "--stat",
    baseCommit
  ]).catch(() => "");
  const statParts = [trackedStat];
  if (untrackedFiles.length > 0) {
    statParts.push(
      `Untracked files (${untrackedFiles.length}):\n${untrackedFiles
        .map((file) => ` ?? ${file}`)
        .join("\n")}`
    );
  }
  const diffStat = statParts.filter(Boolean).join("\n\n");

  const trackedDiff = await runGit(resolvedWorktree, [
    "diff",
    baseCommit
  ]).catch(() => "");
  const previewParts: string[] = [];
  if (trackedDiff) previewParts.push(trackedDiff);
  for (const file of untrackedFiles) {
    const fullPath = path.join(resolvedWorktree, file);
    let snippet = "";
    try {
      const buf = fs.readFileSync(fullPath);
      if (buf.includes(0)) {
        snippet = "[binary file]";
      } else {
        const text = buf.toString("utf8");
        snippet = text.length > 2_000 ? `${text.slice(0, 2_000)}\n…` : text;
      }
    } catch {
      snippet = "[unreadable file]";
    }
    previewParts.push(`--- /dev/null\n+++ b/${file}\n${snippet}`);
  }
  const fullPreview = previewParts.join("\n\n");
  const truncated = fullPreview.length > MAX_DIFF_PREVIEW_CHARS;
  const diffPreview = truncated
    ? `${fullPreview.slice(0, MAX_DIFF_PREVIEW_CHARS)}\n… [diff preview truncated]`
    : fullPreview;

  return {
    exists: true,
    gitRoot,
    committedCount,
    changedFiles,
    diffStat,
    diffPreview,
    truncated,
    mainRepoClean
  };
}

export async function removeTaskWorktree(input: {
  worktreeRoot: string;
  sourceCwd?: string;
  gitRoot?: string;
  worktreeBaseDir: string;
}): Promise<{ removed: boolean }> {
  const resolvedWorktree = assertManagedWorktreePath(
    input.worktreeRoot,
    input.worktreeBaseDir
  );
  const resolvedBase = canonicalizeForBoundaryCheck(input.worktreeBaseDir);
  const gitRoot = await resolveTargetGitRoot(input.sourceCwd, input.gitRoot);

  if (!fs.existsSync(resolvedWorktree)) {
    if (gitRoot) {
      await runGit(gitRoot, ["worktree", "prune"]).catch(() => {});
    }
    return { removed: false };
  }

  let removedByGit = false;
  if (gitRoot) {
    try {
      await runGit(gitRoot, [
        "worktree",
        "remove",
        "--force",
        resolvedWorktree
      ]);
      removedByGit = !fs.existsSync(resolvedWorktree);
    } catch {
      removedByGit = false;
    }
  }

  if (!removedByGit && fs.existsSync(resolvedWorktree)) {
    fs.rmSync(resolvedWorktree, { recursive: true, force: true });
    if (gitRoot) {
      await runGit(gitRoot, ["worktree", "prune"]).catch(() => {});
    }
  }

  const parentDir = path.dirname(resolvedWorktree);
  if (parentDir !== resolvedBase && isWithin(resolvedBase, parentDir)) {
    try {
      if (fs.existsSync(parentDir) && fs.readdirSync(parentDir).length === 0) {
        fs.rmdirSync(parentDir);
      }
    } catch {
      // Best-effort empty container cleanup.
    }
  }

  return { removed: true };
}

export async function applyTaskWorktreeChanges(input: {
  worktreeRoot: string;
  sourceCwd: string;
  gitRoot?: string;
  baseCommit?: string;
  worktreeBaseDir: string;
  allowDirtyTarget?: boolean;
  cleanupAfterApply?: boolean;
}): Promise<ApplyTaskWorktreeResult> {
  const resolvedWorktree = assertManagedWorktreePath(
    input.worktreeRoot,
    input.worktreeBaseDir
  );
  if (!fs.existsSync(resolvedWorktree)) {
    throw new Error("Task worktree directory no longer exists");
  }
  const gitRoot = await resolveTargetGitRoot(input.sourceCwd, input.gitRoot);
  if (!gitRoot) {
    throw new Error("Unable to locate source Git repository");
  }

  const mainRepoStatus = await runGit(gitRoot, ["status", "--porcelain"]);
  if (mainRepoStatus.length > 0 && !input.allowDirtyTarget) {
    throw new Error(
      "Main repository has uncommitted changes. Commit or stash them first, or explicitly pass allowDirtyTarget=true."
    );
  }

  const baseCommit = await resolveWorktreeBaseCommit(
    resolvedWorktree,
    gitRoot,
    input.baseCommit
  );

  // Never pre-create GIT_INDEX_FILE before `git read-tree` (an empty 0-byte file fails).
  const tmpIndex = path.join(os.tmpdir(), `freebuddy-wt-idx-${randomUUID()}`);
  const indexEnv = { ...process.env, GIT_INDEX_FILE: tmpIndex };
  let appliedFiles: string[] = [];
  let rawPatch = "";

  try {
    await runGit(resolvedWorktree, ["read-tree", baseCommit], { env: indexEnv });
    await runGit(resolvedWorktree, ["add", "-A"], { env: indexEnv });
    const namesOut = await runGit(
      resolvedWorktree,
      ["diff", "--cached", "--name-only", baseCommit],
      { env: indexEnv }
    );
    appliedFiles = namesOut
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    const patchResult = await execFileAsync(
      "git",
      ["-C", resolvedWorktree, "diff", "--cached", "--binary", baseCommit],
      {
        encoding: "utf8",
        maxBuffer: MAX_PATCH_OUTPUT,
        windowsHide: true,
        env: indexEnv
      }
    );
    rawPatch = patchResult.stdout;
  } finally {
    fs.rmSync(tmpIndex, { force: true });
  }

  if (!rawPatch.trim()) {
    let cleanedUp = false;
    if (input.cleanupAfterApply) {
      await removeTaskWorktree({
        worktreeRoot: resolvedWorktree,
        sourceCwd: input.sourceCwd,
        gitRoot,
        worktreeBaseDir: input.worktreeBaseDir
      });
      cleanedUp = true;
    }
    return {
      appliedFiles: [],
      cleanedUp,
      message: "No changes to apply from worktree."
    };
  }

  const tmpPatch = path.join(
    os.tmpdir(),
    `freebuddy-wt-patch-${randomUUID()}.patch`
  );
  try {
    fs.writeFileSync(tmpPatch, rawPatch, "utf8");
    try {
      await runGit(gitRoot, ["apply", "--check", tmpPatch]);
    } catch (error) {
      throw new Error(
        `Worktree patch conflicts with target repository: ${gitErrorMessage(error)}`
      );
    }
    try {
      await runGit(gitRoot, ["apply", tmpPatch]);
    } catch (error) {
      throw new Error(
        `Failed to apply worktree patch: ${gitErrorMessage(error)}`
      );
    }
  } finally {
    fs.rmSync(tmpPatch, { force: true });
  }

  let cleanedUp = false;
  if (input.cleanupAfterApply) {
    await removeTaskWorktree({
      worktreeRoot: resolvedWorktree,
      sourceCwd: input.sourceCwd,
      gitRoot,
      worktreeBaseDir: input.worktreeBaseDir
    });
    cleanedUp = true;
  }

  return {
    appliedFiles,
    cleanedUp,
    message: `Applied ${appliedFiles.length} file(s) from worktree to ${gitRoot}.`
  };
}
