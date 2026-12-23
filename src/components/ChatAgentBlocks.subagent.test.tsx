// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, describe, expect, it } from "vitest"
import { ToolCallList } from "@/components/ChatAgentBlocks"
import { applyToolUpdate } from "@/hooks/useCodingChat"
import type { ChatToolRecord } from "@/lib/chat-history"

afterEach(() => {
  cleanup()
})

describe("subagent and parallel task progress", () => {
  it("extracts initial tasks from rawInput and live progress from TaskToolDetails", () => {
    let tools: ChatToolRecord[] = []
    tools = applyToolUpdate(tools, {
      sessionUpdate: "tool_call",
      toolCallId: "tc-1",
      title: "task",
      name: "task",
      kind: "other",
      status: "pending",
      rawInput: {
        tasks: [
          { id: "explore-ui", agent: "explore", description: "Inspect chat layout" },
          { id: "fix-acp", agent: "implement", description: "Fix ACP session keepalive" },
        ],
      },
    })

    expect(tools).toHaveLength(1)
    expect(tools[0].subagents).toHaveLength(2)
    expect(tools[0].subagents?.[0]).toMatchObject({
      id: "explore-ui",
      agent: "explore",
      description: "Inspect chat layout",
      status: "running",
    })

    tools = applyToolUpdate(tools, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-1",
      status: "in_progress",
      rawOutput: {
        content: [],
        details: {
          progress: [
            {
              index: 0,
              id: "explore-ui",
              agent: "explore",
              status: "completed",
              description: "Inspect chat layout",
              toolCount: 4,
              durationMs: 6200,
              recentTools: [{ tool: "read", args: "src/components/ChatPanel.tsx", endMs: 6000 }],
            },
            {
              index: 1,
              id: "fix-acp",
              agent: "implement",
              status: "running",
              description: "Fix ACP session keepalive",
              currentTool: "edit",
              currentToolArgs: "src/components/TabbedPanel.tsx",
              toolCount: 2,
              durationMs: 12400,
              modelOverride: "anthropic/claude-sonnet-4",
              inflightTaskDetails: {
                progress: [
                  {
                    index: 0,
                    id: "nested-check",
                    agent: "reviewer",
                    status: "running",
                    description: "Verify tests",
                    lastIntent: "Running vitest",
                    toolCount: 1,
                    durationMs: 2100,
                  },
                ],
              },
            },
          ],
        },
      },
    })

    expect(tools[0].subagents).toHaveLength(2)
    expect(tools[0].subagents?.[0].status).toBe("completed")
    expect(tools[0].subagents?.[1]).toMatchObject({
      id: "fix-acp",
      agent: "implement",
      status: "running",
      currentTool: "edit",
      currentToolArgs: "src/components/TabbedPanel.tsx",
      model: "anthropic/claude-sonnet-4",
    })
    expect(tools[0].subagents?.[1].children).toHaveLength(1)
    expect(tools[0].subagents?.[1].children?.[0]).toMatchObject({
      id: "nested-check",
      agent: "reviewer",
      lastIntent: "Running vitest",
    })
  })

  it("extracts snapshots from SubagentToolDetails (subagent await/inspect)", () => {
    let tools: ChatToolRecord[] = []
    tools = applyToolUpdate(tools, {
      sessionUpdate: "tool_call_update",
      toolCallId: "tc-sub",
      title: "subagent await",
      status: "in_progress",
      rawOutput: {
        details: {
          subagents: [
            {
              id: "sa-1",
              jobId: "job-1",
              status: "running",
              label: "design-bench",
              agent: "researcher",
              description: "Compare benchmark screenshots",
              durationMs: 8500,
              effectiveModel: "openai/gpt-5",
              progress: {
                currentTool: "read",
                currentToolArgs: "mail/benchmark.png",
                toolCount: 3,
              },
            },
          ],
        },
      },
    })

    expect(tools[0].subagents).toHaveLength(1)
    expect(tools[0].subagents?.[0]).toMatchObject({
      id: "sa-1",
      agent: "researcher",
      label: "design-bench",
      currentTool: "read",
      currentToolArgs: "mail/benchmark.png",
      model: "openai/gpt-5",
    })
  })

  it("renders live subagent cards auto-expanded with current tool activity and parallel count", () => {
    const tools: ChatToolRecord[] = [
      {
        id: "tc-1",
        title: "task",
        kind: "other",
        status: "in_progress",
        subagents: [
          {
            id: "a1",
            agent: "explore",
            status: "completed",
            description: "Read existing styles",
            toolCount: 3,
            durationMs: 4000,
          },
          {
            id: "a2",
            agent: "implement",
            status: "running",
            description: "Apply open-source redesign",
            currentTool: "edit",
            currentToolArgs: "src/App.tsx",
            toolCount: 2,
            durationMs: 9000,
            model: "anthropic/claude-sonnet-4",
          },
        ],
      },
      {
        id: "tc-2",
        title: "read package.json",
        kind: "read",
        status: "in_progress",
      },
    ]

    render(
      <ToolCallList
        streaming
        tools={tools}
        cwd="/repo"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
        parallelLabel={(n) => `${n}개 병렬 진행 중`}
        subagentSummary={(r, d, total) => `${r}개 실행 중 · ${d}/${total}`}
      />,
    )

    expect(screen.getByRole("status").textContent).toBe("2개 병렬 진행 중")
    expect(screen.getByText("1개 실행 중 · 1/2")).toBeTruthy()
    expect(screen.getByText("explore")).toBeTruthy()
    expect(screen.getByText("implement")).toBeTruthy()
    expect(screen.getByText("Apply open-source redesign")).toBeTruthy()
    expect(screen.getByText("↳ edit src/App.tsx")).toBeTruthy()
    expect(screen.getByText("claude-sonnet-4")).toBeTruthy()
  })

  it("shows subagents of a stopped call as stopped, with nothing left spinning", () => {
    const { container } = render(
      <ToolCallList
        streaming={false}
        tools={[
          {
            id: "tc-1",
            title: "Failed: task",
            kind: "other",
            status: "failed",
            output: "partial\r\nOperation aborted\r\n",
            subagents: [
              { id: "a1", agent: "explore", status: "aborted" },
              { id: "a2", agent: "implement", status: "running" },
            ],
          },
        ]}
        cwd="/repo"
        copyLabel="Copy"
        copiedLabel="Copied"
        skippedLabel="Skipped"
        skippedHint="Not run"
        stoppedLabel="Stopped"
        phaseLabel="Thinking"
        stepsLabel={(n) => `${n} steps`}
      />,
    )
    fireEvent.click(screen.getAllByRole("button")[0])
    fireEvent.click(screen.getByText("task"))
    expect(screen.getByText("implement")).toBeTruthy()
    expect(container.querySelector(".animate-spin")).toBeNull()
    expect(container.querySelector(".text-destructive")).toBeNull()
  })
})
