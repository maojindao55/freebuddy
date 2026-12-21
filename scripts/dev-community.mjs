import path from "node:path";

export const DEV_COMMUNITY_RELAY_PORT = 29083;

/**
 * Parses `--community` and `--community-reset` CLI flags for `dev-electron.mjs`.
 */
export function parseCommunityFlags(argv) {
  let communityEnabled = false;
  let communityReset = false;

  for (const arg of argv) {
    if (arg === "--community") {
      communityEnabled = true;
      continue;
    }
    if (arg === "--community-reset") {
      communityEnabled = true;
      communityReset = true;
    }
  }

  return {
    communityEnabled,
    communityReset
  };
}

/**
 * Resolves the persistent local community SQLite directory strictly inside `rootDir`.
 */
export function resolveCommunityDataDir(rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  const dataDir = path.resolve(resolvedRoot, ".local", "dev-community");
  const relative = path.relative(resolvedRoot, dataDir);
  if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error("Local community data directory is outside the repository root");
  }
  return dataDir;
}
