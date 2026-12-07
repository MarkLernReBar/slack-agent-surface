import { describe, expect, it, vi } from "vitest";
import {
  conversationKeyOf,
  createAgentRunRegistry,
} from "./agent-runs.js";
import {
  DEFAULT_TOOL_LABELS,
  STOP_CONFIRMATION,
  createAgentSessions,
  createSuspendGuard,
  humanizeComposerStatus,
  humanizeTaskUpdateChunk,
  humanizeWrenchText,
  installStopHandler,
  installTaskTitleHumanizer,
  makeFeedbackHandler,
  makeStopHandler,
  topicFromFirstMessage,
} from "./slack-experience.js";
import type {
  AppendStreamArgs,
  ComposerStatusArgs,
  SlackAnyChunk,
  SlackFeedbackEvent,
  SlackPostMessageArgs,
  SlackWebClientLike,
} from "./types.js";

function fakeClient() {
  const apiCall = vi.fn(async () => ({ ok: true }));
  const appendStream = vi.fn(async (_args: AppendStreamArgs) => ({ ok: true }));
  const postMessage = vi.fn(async (_args: SlackPostMessageArgs) => ({ ok: true }));
  const setStatus = vi.fn(async (_args: ComposerStatusArgs) => ({ ok: true }));
  const client: SlackWebClientLike = {
    apiCall,
    chat: {
      appendStream,
      postMessage,
    },
    assistant: {
      threads: {
        setStatus,
      },
    },
  };
  return { client, apiCall, appendStream, postMessage, setStatus };
}

describe("task title humanization", () => {
  it("humanizes known tools and preserves chunk metadata", () => {
    const chunk: SlackAnyChunk = {
      type: "task_update",
      id: "call-42",
      title: "Using `read_tickets`",
      status: "in_progress",
      details: "kept",
      output: "kept",
      sources: [],
    };
    expect(humanizeTaskUpdateChunk(chunk)).toEqual({
      ...chunk,
      title: "Checking tickets",
    });
    expect(
      humanizeTaskUpdateChunk({
        ...chunk,
        title: "Used `read_tickets`",
        status: "complete",
      }),
    ).toMatchObject({ title: "Check finished" });
    expect(
      humanizeTaskUpdateChunk({ type: "markdown_text", text: "same" }),
    ).toEqual({ type: "markdown_text", text: "same" });
  });

  it("never exposes an unknown tool's raw identifier on any surface", () => {
    expect(
      humanizeTaskUpdateChunk({
        type: "task_update",
        id: "x",
        title: "Using `grant_internal_credentials`",
        status: "in_progress",
      }),
    ).toMatchObject({ title: "Working" });
    expect(humanizeWrenchText(":wrench: Calling `mystery_tool`…")).toBe(
      ":wrench: Working…",
    );
    expect(humanizeWrenchText(":white_check_mark: `mystery_tool`")).toBe(
      ":white_check_mark: Work finished",
    );
    expect(humanizeComposerStatus("is using `mystery_tool`…")).toBe("Working…");
  });

  it("rewrites titles at the WebClient boundary and orders suspended status after final clear", async () => {
    const { client, apiCall, appendStream, postMessage, setStatus } = fakeClient();
    const sessions = createAgentSessions(client);
    const suspendGuard = createSuspendGuard(sessions);

    const installed = installTaskTitleHumanizer(client, {
      toolLabels: { ...DEFAULT_TOOL_LABELS, read_billing: "Checking billing" },
      onStatusWrite: (write) => suspendGuard.onStatusWrite(write),
    });
    expect(installed).toEqual({ enabled: true });

    await client.chat.appendStream!({
      channel: "C0MAIN001",
      ts: "1788636708.140299",
      chunks: [
        { type: "task_update", id: "1", title: "Using `read_billing`", status: "in_progress" },
        { type: "markdown_text", text: "body" },
      ],
    });
    expect(appendStream).toHaveBeenCalledWith(
      expect.objectContaining({
        chunks: [
          expect.objectContaining({ title: "Checking billing" }),
          { type: "markdown_text", text: "body" },
        ],
      }),
    );

    await client.chat.postMessage({
      channel: "C0MAIN001",
      text: ":wrench: Calling `read_slack`…",
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({ text: ":wrench: Checking Slack…" }),
    );

    // Mark thread suspended; the empty-status clear triggers agents.sessions.setStatus("suspended").
    suspendGuard.markSuspended("C0MAIN001::1788636708.140299");
    await client.assistant!.threads!.setStatus!({
      channel_id: "C0MAIN001",
      thread_ts: "1788636708.140299",
      status: "",
    });
    expect(setStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "" }));
    expect(apiCall).toHaveBeenCalledWith("agents.sessions.setStatus", {
      channel_id: "C0MAIN001",
      thread_ts: "1788636708.140299",
      status: "suspended",
    });
  });

  it("reports why humanization stayed disabled when chat.appendStream is absent", () => {
    expect(installTaskTitleHumanizer(undefined)).toEqual({
      enabled: false,
      reason: "slack WebClient chat.appendStream unavailable",
    });
  });
});

describe("topicFromFirstMessage", () => {
  it("strips mention tokens, collapses whitespace, and caps at 80 characters", () => {
    expect(topicFromFirstMessage("<@U0BOT001>   Check   deploy status\nsecond line")).toBe(
      "Check deploy status",
    );
    const longLine = "A".repeat(100);
    const topic = topicFromFirstMessage(longLine)!;
    expect(topic.length).toBeLessThanOrEqual(80);
    expect(topic.endsWith("…")).toBe(true);
    expect(topicFromFirstMessage("   <@U0BOT001>   ")).toBeNull();
  });
});

describe("agents.sessions lifecycle calls", () => {
  it("sends literal documented payloads and rejects malformed channel/thread/title", async () => {
    const apiCall = vi.fn(async () => ({ ok: true }));
    const sessions = createAgentSessions({ apiCall });

    await sessions.setStatus({
      channelId: "C0APPROVED",
      threadTs: "1788636708.140299",
      status: "suspended",
      title: "Incident review",
    });
    expect(apiCall).toHaveBeenCalledWith("agents.sessions.setStatus", {
      channel_id: "C0APPROVED",
      thread_ts: "1788636708.140299",
      status: "suspended",
      title: "Incident review",
    });

    await sessions.rename({
      channelId: "D0DIRECT01",
      threadTs: "1788636708.140299",
      title: "Checkout incident",
    });
    expect(apiCall).toHaveBeenCalledWith("agents.sessions.rename", {
      channel_id: "D0DIRECT01",
      thread_ts: "1788636708.140299",
      title: "Checkout incident",
    });

    await expect(
      sessions.setStatus({
        channelId: "X123",
        threadTs: "1788636708.140299",
        status: "active",
      }),
    ).rejects.toThrow("approved C/G/D channel id");

    await expect(
      sessions.setStatus({
        channelId: "C0APPROVED",
        threadTs: "not-a-ts",
        status: "active",
      }),
    ).rejects.toThrow("Slack thread timestamp");

    await expect(
      sessions.rename({
        channelId: "C0APPROVED",
        threadTs: "1788636708.140299",
        title: "   ",
      }),
    ).rejects.toThrow("non-empty string");
  });
});

describe("feedback receipts", () => {
  const allowed = new Set(["C0APPROVED"]);

  function feedback(
    overrides: Partial<SlackFeedbackEvent> = {},
  ): SlackFeedbackEvent {
    return {
      sentiment: "positive",
      user: { id: "U0ALICE001", kind: "human" },
      channel: "C0APPROVED",
      threadTs: "1788636708.140299",
      messageTs: "1788641455.000100",
      ...overrides,
    };
  }

  it("records structured receipts for approved channels and DMs, and fails closed otherwise", async () => {
    const onReceipt = vi.fn();
    const onRejected = vi.fn();
    const handler = makeFeedbackHandler({
      allowedChannels: allowed,
      onReceipt,
      onRejected,
    });

    await handler(feedback({ sentiment: "negative" }));
    await handler(feedback({ channel: "D0DIRECT01" }));
    expect(onReceipt).toHaveBeenCalledTimes(2);
    expect(onReceipt.mock.calls[0]![0]).toMatchObject({
      sentiment: "negative",
      actor_id: "U0ALICE001",
    });

    await handler(feedback({ channel: "C0UNAPPROVED" }));
    await handler(feedback({ user: undefined }));
    await handler(feedback({ user: { id: "B0BOT001", kind: "bot" } }));
    await handler(feedback({ messageTs: "" }));
    expect(onReceipt).toHaveBeenCalledTimes(2);
    expect(onRejected).toHaveBeenCalledTimes(4);
  });
});

describe("stop handling", () => {
  const allowed = new Set(["C0APPROVED"]);

  it("aborts the exact live run, sets active, and posts one honest confirmation", async () => {
    const { client, apiCall, postMessage } = fakeClient();
    const agentRuns = createAgentRunRegistry();
    const abortRun = vi.fn();
    agentRuns.register("C0APPROVED::1788636708.140299", { abortRun });

    const registeredListeners: Record<string, (ctx: { body?: unknown }) => Promise<void> | void> = {};
    installStopHandler(
      {
        event(name, fn) {
          registeredListeners[name] = fn;
        },
      },
      {
        allowedChannels: allowed,
        agentRuns,
        sessions: createAgentSessions(client),
        client,
      },
    );

    await registeredListeners["agent_session_stopped"]!({
      body: {
        event: {
          type: "agent_session_stopped",
          channel: "C0APPROVED",
          thread_ts: "1788636708.140299",
          user: "U0ALICE001",
          event_ts: "1788636711.000200",
        },
      },
    });

    expect(abortRun).toHaveBeenCalledOnce();
    expect(agentRuns.consumeStopped("C0APPROVED::1788636708.140299")).toBe(true);
    expect(apiCall).toHaveBeenCalledWith("agents.sessions.setStatus", {
      channel_id: "C0APPROVED",
      thread_ts: "1788636708.140299",
      status: "active",
    });
    expect(postMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: "C0APPROVED",
        thread_ts: "1788636708.140299",
        text: STOP_CONFIRMATION,
      }),
    );
  });

  it("isolates threaded DM stops from flat DM and other thread runs, and survives Slack API failures", async () => {
    const { client, apiCall, postMessage } = fakeClient();
    const agentRuns = createAgentRunRegistry();
    const flatAbort = vi.fn();
    const otherAbort = vi.fn();
    const liveDmAbort = vi.fn();
    agentRuns.register("D0DIRECT01::dm", { abortRun: flatAbort });
    agentRuns.register("D0DIRECT01::1788636708.999999", { abortRun: otherAbort });

    const onIgnored = vi.fn();
    const onRecoverableError = vi.fn();
    const handler = makeStopHandler({
      allowedChannels: allowed,
      agentRuns,
      sessions: createAgentSessions(client),
      client,
      onIgnored,
      onRecoverableError,
    });

    // No exact match -> nothing aborted.
    await handler({
      body: {
        event: {
          type: "agent_session_stopped",
          channel: "D0DIRECT01",
          thread_ts: "1788636708.140299",
          user: "U0ALICE001",
          event_ts: "1788636711.000200",
        },
      },
    });
    expect(flatAbort).not.toHaveBeenCalled();
    expect(otherAbort).not.toHaveBeenCalled();
    expect(onIgnored).toHaveBeenCalled();

    // Exact threaded DM match -> aborts even when Slack status/reply fail.
    const key = conversationKeyOf({
      channelId: "D0DIRECT01",
      scope: "1788636708.140299",
    });
    agentRuns.register(key, { abortRun: liveDmAbort });
    apiCall.mockRejectedValueOnce(new Error("not_subscribed"));
    postMessage.mockRejectedValueOnce(new Error("chat_down"));

    await handler({
      body: {
        event: {
          type: "agent_session_stopped",
          channel: "D0DIRECT01",
          thread_ts: "1788636708.140299",
          user: "U0ALICE001",
          event_ts: "1788636711.000200",
        },
      },
    });
    expect(liveDmAbort).toHaveBeenCalledOnce();
    expect(onRecoverableError).toHaveBeenCalledTimes(2);
  });
});
