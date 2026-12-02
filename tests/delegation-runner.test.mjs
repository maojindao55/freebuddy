import "./fixtures/electron-stub.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

test("parked delegate turn closes yield but preserves actual tool outcomes", async () => {
  const { finalizeDelegateToolCalls } = await import("../dist-electron/cli/delegationRunner.js");
  const calls = [
    { kind: "tool-call", id: "yield", tool: "mcp.freebuddy-delegate.yield_to_delegates", status: "running" },
    { kind: "tool-call", id: "read", tool: "read", status: "running" },
    { kind: "tool-call", id: "read", tool: "read", status: "completed", output: "ok" },
    { kind: "tool-call", id: "failed", tool: "read", status: "failed" },
    { kind: "tool-call", id: "abandoned", tool: "write", status: "running" }
  ];
  const result = finalizeDelegateToolCalls(calls, true);
  const latest = new Map(result.map(call => [call.id, call]));
  assert.equal(latest.get("yield").status, "completed");
  assert.equal(latest.get("read").output, "ok");
  assert.equal(latest.get("failed").status, "failed");
  assert.equal(latest.get("abandoned").status, "failed");
  assert.equal(calls[0].status, "running");
  assert.equal(finalizeDelegateToolCalls(calls, false).at(-2).status, "failed");
});

test("legacy pending yield is recognized by MCP input and terminal calls stay unchanged", async () => {
  const { finalizeDelegateToolCalls } = await import("../dist-electron/cli/delegationRunner.js");
  const calls = [{ kind: "tool-call", id: "y", tool: "execute", status: "pending",
    input: { server: "freebuddy-delegate", tool: "yield_to_delegates" } }];
  assert.equal(finalizeDelegateToolCalls(calls, true).at(-1).status, "completed");
  const terminal = [{ ...calls[0], status: "failed" }];
  assert.equal(finalizeDelegateToolCalls(terminal, true), terminal);
});

test("finalizeDelegateToolCalls closes yield across ACP adapter tool names when successful", async () => {
  const { finalizeDelegateToolCalls } = await import("../dist-electron/cli/delegationRunner.js");
  const variants = [
    { tool: "mcp.freebuddy-delegate.yield_to_delegates" },
    { tool: "mcp__freebuddy-delegate__yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "mcp_freebuddy_delegate_yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "mcp_freebuddy-delegate_yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "freebuddy-delegate: yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "freebuddy-delegate_yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "Tool: freebuddy-delegate/yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "delegate_yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "yield_to_delegates", input: { request_ids: ["r1"] } },
    { tool: "Yield to Accepted Delegates", input: { request_ids: ["r1"] } },
    {
      tool: "execute",
      input: { server: "freebuddy-delegate", tool: "yield_to_delegates", arguments: { request_ids: ["r1"] } }
    }
  ];
  for (const status of ["pending", "running"]) {
    for (const variant of variants) {
      const calls = [{ kind: "tool-call", id: "yield-1", status, ...variant }];
      assert.equal(
        finalizeDelegateToolCalls(calls, true).at(-1).status,
        "completed",
        `expected ${variant.tool} (${status}) to complete on success`
      );
      assert.equal(
        finalizeDelegateToolCalls(calls, false).at(-1).status,
        "failed",
        `expected ${variant.tool} (${status}) to fail on error`
      );
    }
  }
});

test("finalizeDelegateToolCalls preserves non-generic tool name across generic updates", async () => {
  const { finalizeDelegateToolCalls } = await import("../dist-electron/cli/delegationRunner.js");
  const calls = [
    {
      kind: "tool-call",
      id: "y1",
      tool: "mcp_freebuddy_delegate_yield_to_delegates",
      input: { request_ids: ["req-1"] },
      status: "pending"
    },
    { kind: "tool-call", id: "y1", tool: "tool", status: "running" },
    {
      kind: "tool-call",
      id: "y2",
      tool: "mcp__freebuddy-delegate__yield_to_delegates",
      input: { request_ids: ["req-2"] },
      status: "pending"
    },
    { kind: "tool-call", id: "y2", tool: "other", status: "running" }
  ];
  const result = finalizeDelegateToolCalls(calls, true);
  const latest = new Map(result.map((call) => [call.id, call]));
  assert.equal(latest.get("y1").status, "completed");
  assert.equal(latest.get("y1").tool, "mcp_freebuddy_delegate_yield_to_delegates");
  assert.deepEqual(latest.get("y1").input, { request_ids: ["req-1"] });
  assert.equal(latest.get("y2").status, "completed");
  assert.equal(latest.get("y2").tool, "mcp__freebuddy-delegate__yield_to_delegates");
  assert.deepEqual(latest.get("y2").input, { request_ids: ["req-2"] });
});

test("finalizeDelegateToolCalls closes non-yield abandoned tools as failed", async () => {
  const { finalizeDelegateToolCalls } = await import("../dist-electron/cli/delegationRunner.js");
  for (const tool of [
    "mcp_other_server_yield_to_delegates",
    "mcp__freebuddy-delegate__delegate",
    "Guardian Review",
    "read",
    "write"
  ]) {
    const calls = [{ kind: "tool-call", id: "non-yield", tool, status: "running" }];
    assert.equal(
      finalizeDelegateToolCalls(calls, true).at(-1).status,
      "failed",
      `expected ${tool} to remain failed`
    );
  }
});

test("summarizeDelegateOutput joins assistant text items", async () => {
  const { summarizeDelegateOutput } = await import("../dist-electron/cli/delegationRunner.js");
  const items = [
    { kind: "text", role: "assistant", content: "hello " },
    { kind: "thinking", content: "internal" },
    { kind: "text", role: "assistant", content: "world" },
    { kind: "text", role: "user", content: "ignored task echo" },
    { kind: "tool-call", tool: "shell" }
  ];
  assert.equal(summarizeDelegateOutput(items), "hello world");
});

test("summarizeDelegateOutput does not treat tool activity as completed output", async () => {
  const { summarizeDelegateOutput } = await import("../dist-electron/cli/delegationRunner.js");
  assert.match(summarizeDelegateOutput([{ kind: "tool-call", tool: "x" }, { kind: "tool-call", tool: "y" }]), /no assistant response or artifact/i);
  assert.ok(summarizeDelegateOutput([]).length > 0);
  // user-only text is NOT treated as output
  assert.match(summarizeDelegateOutput([{ kind: "text", role: "user", content: "task" }]), /no assistant response or artifact/i);
});

test("delegation output evidence preserves a nested tool failure diagnostic", async () => {
  const { analyzeAgentOutput } = await import("@freebuddy/agent-runtime");
  const evidence = analyzeAgentOutput([
    {
      kind: "tool-call",
      tool: "skill_load",
      status: "completed",
      toolOutputs: [
        {
          kind: "tool-result",
          tool: "skill_load",
          isError: true,
          content: "Skill is not active: hyperframes"
        }
      ]
    }
  ]);
  assert.equal(evidence.hasOutput, false);
  assert.match(evidence.toolError, /Skill is not active: hyperframes/);
  assert.doesNotMatch(evidence.summary, /Completed/);
});

test("file edits count as artifact output even without assistant text", async () => {
  const { analyzeAgentOutput } = await import("@freebuddy/agent-runtime");
  const evidence = analyzeAgentOutput([
    { kind: "file-edit", path: "src/a.ts", action: "update" }
  ]);
  assert.equal(evidence.hasOutput, true);
  assert.equal(evidence.hasArtifactOutput, true);
});

test("a failed final tool update cannot inherit artifact evidence from an earlier snapshot", async () => {
  const { analyzeAgentOutput } = await import("@freebuddy/agent-runtime");
  const evidence = analyzeAgentOutput([
    {
      kind: "tool-call",
      id: "edit-1",
      tool: "apply_patch",
      toolKind: "edit",
      status: "pending",
      toolOutputs: [
        { kind: "file-edit", path: "src/a.ts", action: "update" }
      ]
    },
    {
      kind: "tool-call",
      id: "edit-1",
      tool: "apply_patch",
      toolKind: "edit",
      status: "failed",
      isError: true,
      output: "permission denied"
    }
  ]);
  assert.equal(evidence.hasArtifactOutput, false);
  assert.equal(evidence.hasOutput, false);
  assert.match(evidence.toolError ?? "", /permission denied/);
});

test("a completed final tool update retains artifact evidence from an earlier snapshot", async () => {
  const { analyzeAgentOutput } = await import("@freebuddy/agent-runtime");
  const evidence = analyzeAgentOutput([
    {
      kind: "tool-call",
      id: "edit-1",
      tool: "apply_patch",
      toolKind: "edit",
      status: "pending",
      toolOutputs: [
        { kind: "file-edit", path: "src/a.ts", action: "update" }
      ]
    },
    {
      kind: "tool-call",
      id: "edit-1",
      tool: "apply_patch",
      toolKind: "edit",
      status: "completed"
    }
  ]);
  assert.equal(evidence.hasArtifactOutput, true);
  assert.equal(evidence.hasOutput, true);
  assert.equal(evidence.toolError, null);
});

test("silent team turns fail while upstream errors remain unchanged", async () => {
  const { EMPTY_AGENT_OUTPUT_ERROR, resolveAgentRunError } = await import(
    "../packages/agent-runtime/dist/index.js"
  );
  assert.equal(resolveAgentRunError([], null, 0), EMPTY_AGENT_OUTPUT_ERROR);
  assert.equal(
    resolveAgentRunError(
      [{ kind: "text", role: "user", content: "echoed prompt" }],
      null,
      0
    ),
    EMPTY_AGENT_OUTPUT_ERROR
  );
  assert.equal(
    resolveAgentRunError([], "Internal error: turn failed: rpm exhausted", -1),
    "Internal error: turn failed: rpm exhausted"
  );
  assert.equal(resolveAgentRunError([], null, 9), "Agent exited with code 9.");
  assert.equal(
    resolveAgentRunError(
      [{ kind: "text", role: "assistant", content: "done" }],
      null,
      0
    ),
    null
  );
  assert.equal(resolveAgentRunError([{ kind: "tool-call", tool: "read" }], null, 0), null);
});

test("summarizeDelegateOutput truncates very long assistant text", async () => {
  const { summarizeDelegateOutput } = await import("../dist-electron/cli/delegationRunner.js");
  const out = summarizeDelegateOutput([{ kind: "text", role: "assistant", content: "x".repeat(50_000) }]);
  assert.ok(out.length < 50_000);
  assert.match(out, /truncated/);
});

test("delegate runner persists capped stream JSON instead of the raw collected blob", () => {
  const src = fs.readFileSync(
    new URL("../electron/cli/delegationRunner.ts", import.meta.url),
    "utf8"
  );
  assert.match(src, /serializeStreamItemsForPersist\(collected\)/);
  assert.doesNotMatch(src, /JSON\.stringify\(collected\)/);
});
