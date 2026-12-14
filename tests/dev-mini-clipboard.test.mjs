import assert from "node:assert/strict";
import test from "node:test";
import { createDevMiniClipboard } from "../scripts/dev-mini-clipboard.mjs";

function fakeClipboard() {
  let contents = "original clipboard";
  return {
    set: value => { contents = value; },
    read: () => contents,
    run(command, _args, options) {
      if (command === "/usr/bin/pbcopy") {
        contents = options.input;
        return { status: 0 };
      }
      assert.equal(command, "/usr/bin/pbpaste");
      return { status: 0, stdout: contents };
    }
  };
}

test("the launcher removes its own DEV token from the clipboard", () => {
  const system = fakeClipboard();
  const clipboard = createDevMiniClipboard(system.run);
  assert.equal(clipboard.copyToken("fixture-dev-token"), true);
  clipboard.clearToken();
  assert.equal(system.read(), "");
});

test("DEV cleanup keeps clipboard contents copied after the token", () => {
  const system = fakeClipboard();
  const clipboard = createDevMiniClipboard(system.run);
  assert.equal(clipboard.copyToken("fixture-dev-token"), true);
  system.set("a different clipboard value");
  clipboard.clearToken();
  assert.equal(system.read(), "a different clipboard value");
});

test("an unavailable clipboard allows fallback and leaves no cleanup work", () => {
  const calls = [];
  const clipboard = createDevMiniClipboard(command => {
    calls.push(command);
    return { status: null };
  });
  assert.equal(clipboard.copyToken("fixture-dev-token"), false);
  clipboard.clearToken();
  assert.deepEqual(calls, ["/usr/bin/pbcopy"]);
});
