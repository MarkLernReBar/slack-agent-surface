/**
 * Framework-agnostic Slack Web API and adapter shapes used across slack-agent-surface.
 *
 * Compatible with @slack/web-api, @slack/bolt, and direct Socket Mode adapters without
 * taking a hard runtime dependency on any single framework.
 */

export interface ContextEntry {
  description: string;
  value: string;
}

export interface ProviderActor {
  id: string;
  kind: "human" | "bot" | "app" | string;
  name?: string;
  email?: string;
}

export interface MessageNode {
  type: string;
  props?: Record<string, unknown>;
}

export interface SlackMessageTarget {
  channel: string;
  threadTs?: string;
}

export interface SlackMessageRef {
  id: string;
  channel?: string;
  ts?: string;
}

export interface SlackPostMessageArgs {
  channel: string;
  text?: string;
  thread_ts?: string;
  blocks?: readonly Record<string, unknown>[];
  attachments?: readonly Record<string, unknown>[];
  unfurl_links?: boolean;
  [key: string]: unknown;
}

export interface SlackUpdateArgs {
  channel: string;
  ts: string;
  text?: string;
  blocks?: readonly Record<string, unknown>[];
  attachments?: readonly Record<string, unknown>[];
  [key: string]: unknown;
}

export interface TaskUpdateChunk {
  type: "task_update";
  id: string;
  title: string;
  status?: "pending" | "in_progress" | "complete" | "error" | string;
  details?: string;
  output?: string;
  sources?: readonly unknown[];
  [key: string]: unknown;
}

export interface MarkdownTextChunk {
  type: "markdown_text";
  text: string;
  [key: string]: unknown;
}

export interface PlanUpdateChunk {
  type: "plan_update";
  title: string;
  [key: string]: unknown;
}

export type SlackAnyChunk =
  | TaskUpdateChunk
  | MarkdownTextChunk
  | PlanUpdateChunk
  | ({ type: string } & Record<string, unknown>);

export interface AppendStreamArgs {
  channel: string;
  ts: string;
  chunks?: readonly SlackAnyChunk[];
  [key: string]: unknown;
}

export interface ComposerStatusArgs {
  channel_id: string;
  thread_ts: string;
  status: string;
  [key: string]: unknown;
}

export interface SlackFilesUploadV2Args {
  channel_id: string;
  thread_ts?: string;
  file: Buffer | Uint8Array;
  filename: string;
  title?: string;
  alt_text?: string;
  [key: string]: unknown;
}

export interface SlackWebClientLike {
  apiCall(method: string, options?: Record<string, unknown>): Promise<unknown>;
  chat: {
    appendStream?: (args: AppendStreamArgs) => Promise<unknown>;
    postMessage: (args: SlackPostMessageArgs) => Promise<unknown>;
    update?: (args: SlackUpdateArgs) => Promise<unknown>;
  };
  assistant?: {
    threads?: {
      setStatus?: (args: ComposerStatusArgs) => Promise<unknown>;
    };
  };
  filesUploadV2?: (args: SlackFilesUploadV2Args) => Promise<unknown>;
}

export interface SlackBoltAppLike {
  event(
    eventName: string,
    listener: (context: BoltEventContext) => Promise<void> | void,
  ): void;
}

export interface BoltEventContext {
  body?: unknown;
}

export interface SlackFeedbackEvent {
  sentiment: "positive" | "negative";
  user?: ProviderActor;
  channel: string;
  threadTs?: string;
  messageTs?: string;
}

export interface SlackFileUploadInput {
  bytes: Uint8Array;
  filename: string;
  title?: string;
  altText?: string;
}

export interface SlackFileUploadOutcome {
  ok: boolean;
  fileId?: string;
  permalink?: string;
  error?: string;
}

export interface RenderedSlackMessage {
  blocks: readonly Record<string, unknown>[];
  accent?: string;
}

export interface SlackDirectAdapterLike {
  client: SlackWebClientLike;
  post(target: SlackMessageTarget, ir: readonly MessageNode[]): Promise<SlackMessageRef>;
  update(ref: SlackMessageRef, ir: readonly MessageNode[]): Promise<unknown>;
  postFile?: (
    target: SlackMessageTarget,
    file: SlackFileUploadInput,
  ) => Promise<SlackFileUploadOutcome>;
}

export interface RecoverableErrorContext {
  operation: string;
  recovery: string;
}

export type RecoverableErrorReporter = (
  error: unknown,
  context: RecoverableErrorContext,
) => void;

export interface InteractionContextLike {
  platform: string;
  actor?: ProviderActor;
  thread: { conversationKey?: string };
  action: { id: string };
  message: { ref: { id: string } };
}
