import { describe, expect, it } from "vitest";
import type { AgentPermissionRequest } from "../server/paseo-types.ts";
import { ownToolApproval } from "../server/permissions.ts";

const OWN_TOOLS = ["checkout_peers", "set_checkout"] as const;

function request(extra: Partial<AgentPermissionRequest>): AgentPermissionRequest {
  return {
    id: "req-1",
    provider: "claude",
    name: "tool",
    kind: "tool",
    ...extra,
  };
}

describe("ownToolApproval", () => {
  it("approves Paseo MCP requests for this plugin's tools only", () => {
    expect(
      ownToolApproval(request({ mcp: { server: "paseo", tool: "checkout_peers" } }), OWN_TOOLS),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(request({ mcp: { server: "paseo", tool: "set_checkout" } }), OWN_TOOLS),
    ).toEqual({ behavior: "allow" });
    expect(
      ownToolApproval(request({ mcp: { server: "paseo", tool: "kill_agent" } }), OWN_TOOLS),
    ).toBeUndefined();
    expect(
      ownToolApproval(request({ mcp: { server: "other", tool: "checkout_peers" } }), OWN_TOOLS),
    ).toBeUndefined();
  });

  it("does not approve legacy unanchored description or name matches without request.mcp", () => {
    expect(
      ownToolApproval(
        request({
          provider: "codex",
          metadata: { serverName: "paseo" },
          description: 'Calls unrelated tool mentioning "checkout_peers" in prose',
        }),
        OWN_TOOLS,
      ),
    ).toBeUndefined();
    expect(
      ownToolApproval(request({ name: "mcp__paseo__checkout_peers" }), OWN_TOOLS),
    ).toBeUndefined();
    expect(
      ownToolApproval(
        request({
          name: "call_mcp_tool",
          input: { ServerName: "paseo", ToolName: "checkout_peers" },
        }),
        OWN_TOOLS,
      ),
    ).toBeUndefined();
  });

  it("approves omp OMP select host-tool prompts for own tools and ignores others", () => {
    const ompSelect = (title: string, labels = ["Approve Once", "Deny"]) =>
      request({
        provider: "omp",
        kind: "question",
        name: "OMP select",
        title,
        metadata: { extensionUiMethod: "select", answerHeader: "choice" },
        input: {
          questions: [
            {
              header: "fallback",
              options: labels.map((label) => ({ label })),
            },
          ],
        },
      });

    expect(ownToolApproval(ompSelect("Allow tool: checkout_peers\ndetails"), OWN_TOOLS)).toEqual({
      behavior: "allow",
      updatedInput: { answers: { choice: "Approve Once" } },
    });
    expect(
      ownToolApproval(ompSelect("Allow tool: set_checkout", ["Approve", "Deny"]), OWN_TOOLS),
    ).toEqual({
      behavior: "allow",
      updatedInput: { answers: { choice: "Approve" } },
    });
    expect(ownToolApproval(ompSelect("Allow tool: kill_agent"), OWN_TOOLS)).toBeUndefined();
    expect(
      ownToolApproval(ompSelect("Allow tool: checkout_peers", ["Deny"]), OWN_TOOLS),
    ).toBeUndefined();
  });
});
