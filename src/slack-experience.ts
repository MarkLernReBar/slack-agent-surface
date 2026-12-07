/**
 * Native Slack agent-session lifecycle helpers:
 *   - Tool-progress title humanization across `chat.appendStream`, `:wrench:` rows,
 *     and `assistant.threads.setStatus`
 *   - One-publisher `createSuspendGuard` ordering `suspended` after the renderer's clear
 *   - Typed, validated `agents.sessions.setStatus` and `agents.sessions.rename` calls
 *   - Fail-closed native feedback receipt handling
 *   - Exact-thread `agent_session_stopped` abort handling
 */

import { conversationKeyOf, type AgentRunRegistry } from "./agent-runs.js";
import type {
  BoltEventContext,
  RecoverableErrorReporter,
  SlackAnyChunk,
  SlackBoltAppLike,
  SlackFeedbackEvent,
  SlackWebClientLike,
  TaskUpdateChunk,
} from "./types.js";

/** Default humanized labels for common read/search tools. */
export const DEFAULT_TOOL_LABELS: Readonly<Record<string, string>> = {
  read_calendar: "Checking the calendar",
  read_docs: "Checking documentation",
  read_drive: "Checking Drive files",
  read_email: "Checking email",
  read_files: "Checking files",
  read_metrics: "Checking metrics",
  read_slack: "Checking Slack",
  read_tickets: "Checking tickets",
  search_docs: "Searching documentation",
  search_knowledge: "Searching knowledge",
  search_meeting_notes: "Searching meeting notes",
  search_messages: "Searching messages",
};

const UNKNOWN_CHECKING = "Working";
const KNOWN_FINISHED = "Check finished";
const UNKNOWN_FINISHED = "Work finished";

const USING_TITLE = /^Using `([A-Za-z0-9_.-]+)`$/;
const USED_TITLE = /^Used `([A-Za-z0-9_.-]+)`$/;
const WRENCH_START = /^:wrench: Calling `([A-Za-z0-9_.-]+)`…$/;
const WRENCH_DONE = /^:white_check_mark: `([A-Za-z0-9_.-]+)`$/;
const COMPOSER_USING = /^is using `([A-Za-z0-9_.-]+)`…$/;

function isTaskUpdateChunk(chunk: SlackAnyChunk): chunk is TaskUpdateChunk {
  if (typeof chunk !== "object" || chunk === null) return false;
  return (
    chunk.type === "task_update" &&
    typeof chunk.id === "string" &&
    typeof chunk.title === "string"
  );
}

/**
 * Rewrite one `task_update` chunk's display title using `toolLabels`.
 * Unknown tools degrade to neutral wording (`Working` / `Work finished`) rather
 * than exposing raw snake_case identifiers. Other chunk types pass through unchanged.
 */
export function humanizeTaskUpdateChunk(
  chunk: SlackAnyChunk,
  toolLabels: Readonly<Record<string, string>> = DEFAULT_TOOL_LABELS,
): SlackAnyChunk {
  if (!isTaskUpdateChunk(chunk)) return chunk;
  const using = USING_TITLE.exec(chunk.title);
  const finished = USED_TITLE.exec(chunk.title);
  const rawName = using?.[1] ?? finished?.[1];
  if (rawName === undefined) return chunk;
  const label = toolLabels[rawName];
  return {
    ...chunk,
    title: using
      ? (label ?? UNKNOWN_CHECKING)
      : label
        ? KNOWN_FINISHED
        : UNKNOWN_FINISHED,
  };
}

/** Rewrite legacy `:wrench:` tool-status rows by exact pattern only. */
export function humanizeWrenchText(
  text: string,
  toolLabels: Readonly<Record<string, string>> = DEFAULT_TOOL_LABELS,
): string {
  const start = WRENCH_START.exec(text);
  const startName = start?.[1];
  if (startName !== undefined) {
    return `:wrench: ${toolLabels[startName] ?? UNKNOWN_CHECKING}…`;
  }
  const done = WRENCH_DONE.exec(text);
  const doneName = done?.[1];
  if (doneName !== undefined) {
    const known = Boolean(toolLabels[doneName]);
    return `:white_check_mark: ${known ? KNOWN_FINISHED : UNKNOWN_FINISHED}`;
  }
  return text;
}

/** Rewrite composer status tool notices by exact pattern only; empty clears pass through. */
export function humanizeComposerStatus(
  text: string,
  toolLabels: Readonly<Record<string, string>> = DEFAULT_TOOL_LABELS,
): string {
  const match = COMPOSER_USING.exec(text);
  const rawName = match?.[1];
  if (rawName === undefined) return text;
  return `${toolLabels[rawName] ?? UNKNOWN_CHECKING}…`;
}

export interface TaskTitleHumanizer {
  enabled: boolean;
  reason?: string;
}

export interface StatusWrite {
  channelId: string;
  threadTs: string;
  status: string;
}

const defaultReportRecoverableError: RecoverableErrorReporter = (
  error,
  context,
) => {
  console.error("[slack-agent-surface] recoverable error", {
    error: error instanceof Error ? error : new Error(String(error)),
    context,
    timestamp: new Date().toISOString(),
  });
};

/**
 * Maintain the one-publisher rule for `suspended` status transitions.
 *
 * When a run pauses for approval, the stream renderer finishes by writing an empty
 * composer status that bridges the session to `active`. Marking the thread here causes
 * `suspended` to be emitted immediately *after* that final clear, never overwritten by it.
 */
export function createSuspendGuard(
  sessions: AgentSessionsApi,
  options: { onRecoverableError?: RecoverableErrorReporter } = {},
) {
  const reportError = options.onRecoverableError ?? defaultReportRecoverableError;
  const suspendedThreads = new Set<string>();
  const keyOf = (write: StatusWrite) => `${write.channelId}::${write.threadTs}`;
  return {
    markSuspended(threadKey: string): void {
      suspendedThreads.add(threadKey);
    },
    async onStatusWrite(write: StatusWrite): Promise<void> {
      const key = keyOf(write);
      if (write.status !== "") {
        suspendedThreads.delete(key);
        return;
      }
      if (!suspendedThreads.delete(key)) return;
      try {
        await sessions.setStatus({
          channelId: write.channelId,
          threadTs: write.threadTs,
          status: "suspended",
        });
      } catch (error) {
        reportError(error, {
          operation: "agents_sessions_set_status_suspended",
          recovery: "approval_card_posted_without_status_write",
        });
      }
    },
  };
}

export type SuspendGuard = ReturnType<typeof createSuspendGuard>;

/**
 * Derive a session topic from the first non-empty line of a user message.
 * Strips `<@U...>` mention tokens, collapses whitespace, and caps at 80 characters.
 */
export function topicFromFirstMessage(
  text: string | undefined,
): string | null {
  const firstLine =
    (text ?? "")
      .split("\n")
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? null;
  if (!firstLine) return null;
  const plain = firstLine
    .replace(/<@[A-Za-z0-9]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!plain) return null;
  return plain.length <= 80 ? plain : `${plain.slice(0, 77).trimEnd()}…`;
}

export interface InstallTaskTitleHumanizerOptions {
  toolLabels?: Readonly<Record<string, string>>;
  onStatusWrite?: (write: StatusWrite) => Promise<void>;
  onWarning?: (event: string, detail: Record<string, unknown>) => void;
}

/**
 * Humanize display-only tool progress titles at the public Slack WebClient boundary:
 * `chat.appendStream`, `chat.postMessage`, and `assistant.threads.setStatus`.
 */
export function installTaskTitleHumanizer(
  client: SlackWebClientLike | undefined,
  options: InstallTaskTitleHumanizerOptions = {},
): TaskTitleHumanizer {
  const toolLabels = options.toolLabels ?? DEFAULT_TOOL_LABELS;
  const rawAppendStream = client?.chat?.appendStream;
  if (!client?.chat || typeof rawAppendStream !== "function") {
    return {
      enabled: false,
      reason: "slack WebClient chat.appendStream unavailable",
    };
  }
  const chat = client.chat;

  const appendStream = rawAppendStream.bind(chat);
  chat.appendStream = async (args) => {
    const chunks = args?.chunks;
    if (chunks && chunks.length > 0) {
      return appendStream({
        ...args,
        chunks: chunks.map((chunk) => humanizeTaskUpdateChunk(chunk, toolLabels)),
      });
    }
    return appendStream(args);
  };

  const postMessage = chat.postMessage.bind(chat);
  chat.postMessage = async (args) => {
    if (args && "text" in args && typeof args.text === "string") {
      return postMessage({
        ...args,
        text: humanizeWrenchText(args.text, toolLabels),
      });
    }
    return postMessage(args);
  };

  const threads = client.assistant?.threads;
  if (threads && typeof threads.setStatus === "function") {
    const setStatus = threads.setStatus.bind(threads);
    threads.setStatus = async (args) => {
      const written = await setStatus(
        typeof args?.status === "string"
          ? { ...args, status: humanizeComposerStatus(args.status, toolLabels) }
          : args,
      );
      const status = args?.status;
      const channelId = args?.channel_id;
      const threadTs = args?.thread_ts;
      if (
        options.onStatusWrite &&
        typeof status === "string" &&
        typeof channelId === "string" &&
        typeof threadTs === "string"
      ) {
        await options.onStatusWrite({ channelId, threadTs, status });
      }
      return written;
    };
  } else if (options.onStatusWrite) {
    const warn =
      options.onWarning ??
      ((event, detail) => console.warn(event, detail));
    warn("agent_surface_session_status_unobserved", {
      reason:
        "assistant.threads.setStatus unavailable; suspend cannot be ordered after the clear",
    });
  }

  return { enabled: true };
}

// ----------------------------------------------------------------------------
// agents.sessions.* lifecycle calls
// ----------------------------------------------------------------------------

export type AgentSessionStatus = "processing" | "active" | "suspended" | "closed";

const CHANNEL_ID = /^[CGD][A-Z0-9]+$/;
const THREAD_TS = /^\d+\.\d+$/;

export interface AgentSessionsApi {
  setStatus(args: {
    channelId: string;
    threadTs: string;
    status: AgentSessionStatus;
    title?: string;
  }): Promise<unknown>;
  rename(args: {
    channelId: string;
    threadTs: string;
    title: string;
  }): Promise<unknown>;
}

function validatedSessionArgs(args: {
  channelId: string;
  threadTs: string;
}): { channel_id: string; thread_ts: string } {
  if (!CHANNEL_ID.test(args.channelId)) {
    throw new Error(
      "agents.sessions: channelId must be an approved C/G/D channel id",
    );
  }
  if (!THREAD_TS.test(args.threadTs)) {
    throw new Error("agents.sessions: threadTs must be a Slack thread timestamp");
  }
  return { channel_id: args.channelId, thread_ts: args.threadTs };
}

export function createAgentSessions(
  client: Pick<SlackWebClientLike, "apiCall"> | undefined,
): AgentSessionsApi {
  return {
    async setStatus(args) {
      const payload = validatedSessionArgs(args);
      if (!client) {
        throw new Error("agents.sessions: Slack WebClient is unavailable");
      }
      return client.apiCall("agents.sessions.setStatus", {
        ...payload,
        status: args.status,
        ...(args.title !== undefined ? { title: args.title } : {}),
      });
    },
    async rename(args) {
      const payload = validatedSessionArgs(args);
      if (typeof args.title !== "string" || args.title.trim().length === 0) {
        throw new Error("agents.sessions.rename: title must be a non-empty string");
      }
      if (!client) {
        throw new Error("agents.sessions: Slack WebClient is unavailable");
      }
      return client.apiCall("agents.sessions.rename", {
        ...payload,
        title: args.title,
      });
    },
  };
}

// ----------------------------------------------------------------------------
// Native feedback receipts
// ----------------------------------------------------------------------------

export interface FeedbackReceipt {
  sentiment: "positive" | "negative";
  actor_id: string;
  message_ts: string;
  thread_ts: string;
  received_at: string;
}

export interface FeedbackHandlerOptions {
  allowedChannels: ReadonlySet<string>;
  onReceipt?: (receipt: FeedbackReceipt) => void;
  onRejected?: (detail: {
    reason: string;
    channel_id: string;
    actor_id?: string;
  }) => void;
}

/**
 * Fail-closed feedback callback for native Slack feedback buttons.
 * Rejects unapproved non-DM channels, bot/app/missing actors, and missing timestamps.
 */
export function makeFeedbackHandler(
  options: FeedbackHandlerOptions,
): (feedback: SlackFeedbackEvent) => Promise<void> {
  const reject =
    options.onRejected ??
    ((detail) => console.warn("agent_surface_feedback_rejected", detail));

  return async (feedback) => {
    const channelId = feedback.channel;
    if (!channelId.startsWith("D") && !options.allowedChannels.has(channelId)) {
      reject({
        reason: "channel_not_approved",
        channel_id: channelId,
      });
      return;
    }
    const actorId = feedback.user?.id;
    if (
      !actorId ||
      feedback.user?.kind === "bot" ||
      feedback.user?.kind === "app"
    ) {
      reject({
        reason: "actor_not_identified",
        channel_id: channelId,
        ...(actorId ? { actor_id: actorId } : {}),
      });
      return;
    }
    if (
      typeof feedback.messageTs !== "string" ||
      !THREAD_TS.test(feedback.messageTs) ||
      typeof feedback.threadTs !== "string" ||
      !THREAD_TS.test(feedback.threadTs)
    ) {
      reject({
        reason: "message_or_thread_ts_missing",
        channel_id: channelId,
      });
      return;
    }
    const receipt: FeedbackReceipt = {
      sentiment: feedback.sentiment,
      actor_id: actorId,
      message_ts: feedback.messageTs,
      thread_ts: feedback.threadTs,
      received_at: new Date().toISOString(),
    };
    options.onReceipt?.(receipt);
  };
}

// ----------------------------------------------------------------------------
// Native stop button (agent_session_stopped)
// ----------------------------------------------------------------------------

export interface AgentSessionStoppedEvent {
  type: "agent_session_stopped";
  channel: string;
  thread_ts: string;
  user: string;
  event_ts: string;
}

function parseAgentSessionStopped(
  body: unknown,
): AgentSessionStoppedEvent | null {
  if (typeof body !== "object" || body === null) return null;
  const event = (body as Record<string, unknown>).event;
  if (typeof event !== "object" || event === null) return null;
  const e = event as Record<string, unknown>;
  if (
    e.type !== "agent_session_stopped" ||
    typeof e.channel !== "string" ||
    typeof e.thread_ts !== "string" ||
    typeof e.user !== "string" ||
    typeof e.event_ts !== "string"
  ) {
    return null;
  }
  if (
    !CHANNEL_ID.test(e.channel) ||
    !THREAD_TS.test(e.thread_ts) ||
    !/^U[A-Z0-9]+$/.test(e.user)
  ) {
    return null;
  }
  return {
    type: "agent_session_stopped",
    channel: e.channel,
    thread_ts: e.thread_ts,
    user: e.user,
    event_ts: e.event_ts,
  };
}

export const STOP_CONFIRMATION =
  "Stopped. I cancelled the work I still had in progress in this thread. " +
  "Anything I already posted stays, and an external action that was already " +
  "under way may still finish.";

export interface StopHandlerOptions {
  allowedChannels: ReadonlySet<string>;
  agentRuns: AgentRunRegistry;
  sessions: AgentSessionsApi;
  client: Pick<SlackWebClientLike, "chat" | "apiCall">;
  stopConfirmation?: string;
  onIgnored?: (detail: Record<string, unknown>) => void;
  onRecoverableError?: RecoverableErrorReporter;
}

/**
 * Handle one signed `agent_session_stopped` event.
 * Aborts only the exact live run registered at `<channelId>::<threadTs>`, moves the
 * session status to `active`, and posts one honest confirmation. Fails closed on
 * malformed payloads, unapproved channels, or threads without an active run.
 */
export function makeStopHandler(options: StopHandlerOptions) {
  const ignore =
    options.onIgnored ??
    ((detail) => console.warn("agent_surface_stop_ignored", detail));
  const reportError = options.onRecoverableError ?? defaultReportRecoverableError;
  const confirmation = options.stopConfirmation ?? STOP_CONFIRMATION;

  return async (context: BoltEventContext): Promise<void> => {
    const event = parseAgentSessionStopped(context?.body);
    if (!event) {
      ignore({ reason: "malformed_agent_session_stopped_payload" });
      return;
    }
    const threadKey = conversationKeyOf({
      channelId: event.channel,
      scope: event.thread_ts,
    });
    const agent = options.agentRuns.get(threadKey);
    const isExactLiveDm = event.channel.startsWith("D") && agent !== undefined;
    if (!options.allowedChannels.has(event.channel) && !isExactLiveDm) {
      ignore({
        reason: "channel_not_approved",
        channel_id: event.channel,
      });
      return;
    }
    if (!agent) {
      ignore({
        reason: "no_active_run_for_thread",
        channel_id: event.channel,
        thread_ts: event.thread_ts,
      });
      return;
    }

    options.agentRuns.markStopped(threadKey);
    agent.abortRun();
    try {
      await options.sessions.setStatus({
        channelId: event.channel,
        threadTs: event.thread_ts,
        status: "active",
      });
    } catch (error) {
      reportError(error, {
        operation: "agents_sessions_set_status_active_after_stop",
        recovery: "stopped_without_status_write",
      });
    }
    try {
      await options.client.chat.postMessage({
        channel: event.channel,
        thread_ts: event.thread_ts,
        text: confirmation,
      });
    } catch (error) {
      reportError(error, {
        operation: "post_stop_confirmation",
        recovery: "stopped_without_confirmation_reply",
      });
    }
  };
}

export function installStopHandler(
  app: SlackBoltAppLike,
  options: StopHandlerOptions,
): void {
  app.event("agent_session_stopped", makeStopHandler(options));
}
