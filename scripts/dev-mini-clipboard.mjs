import { spawnSync } from "node:child_process";

export function createDevMiniClipboard(run = spawnSync) {
  let copiedToken;

  function copy(text) {
    const copied = run("/usr/bin/pbcopy", [], {
      input: text,
      stdio: ["pipe", "ignore", "ignore"],
      timeout: 1_000
    });
    return copied.status === 0;
  }

  return {
    copyToken(token) {
      if (!copy(token)) return false;
      copiedToken = token;
      return true;
    },

    clearToken() {
      const token = copiedToken;
      copiedToken = undefined;
      if (!token) return;
      const current = run("/usr/bin/pbpaste", [], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        maxBuffer: 1_024,
        timeout: 1_000
      });
      if (current.status === 0 && current.stdout === token) copy("");
    }
  };
}
