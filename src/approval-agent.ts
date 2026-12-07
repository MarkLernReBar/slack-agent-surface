/**
 * Conversation-bound HITL approval routing, principal hoisting, and clicker authority.
 *
 * Enforces four invariants on every agent run and approval resume:
 *   1. Caller-controlled context and forwardedProps cannot spoof approval fields.
 *   2. Reserved `reserved:trusted-principal` context entries are parsed and hoisted
 *      into `forwardedProps.trusted_principal`, then stripped from model-visible context.
 *   3. Resume payloads must carry a `checkpoint_thread_id` matching the active Slack
 *      conversation prefix (`slack-<channelId>-<threadTs|dm>-<uuid>`), blocking
 *      cross-thread or cross-channel approval replay.
 *   4. Revision-bound approval grants exist only inside the authenticated clicker's
 *      `AsyncLocalStorage` scope and must match the resume payload verbatim.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import {
  slackThreadKeyOfThreadId,
  type AgentRunRegistry,
  type StoppableAgent,
} from "./agent-runs.js";
import type {
  ContextEntry,
  InteractionContextLike,
  ProviderActor,
} from "./types.js";

export const TRUSTED_PRINCIPAL_CONTEXT = "reserved:trusted-principal";

export interface TrustedPrincipal {
  schema_version: "agent_user_principal_v1";
  workspace_id: string;
  actor_user_id: string;
  channel_id: string;
  thread_ts: string;
  event_id: string;
  issued_at: string;
}

export interface ApprovalResumePayload {
  confirmed: boolean;
  checkpoint_thread_id: string;
  revision_id: string;
}

export interface ApprovalGrant {
  schema_version: "agent_approval_grant_v1";
  revision_id: string;
  checkpoint_thread_id: string;
  confirmed: boolean;
  workspace_id: string;
  actor_user_id: string;
  channel_id: string;
  thread_ts: string;
  action_id: string;
  message_id: string | null;
  observed_at: string;
}

export interface ClickerPrincipal {
  schema_version: "agent_clicker_principal_v1";
  actor_user_id: string;
  channel_id: string;
  thread_ts: string;
  action_id: string;
  observed_at: string;
}

const WORKSPACE_RE = /^T[A-Z0-9]{6,}$/;
const USER_RE = /^[UED][A-Z0-9]{6,}$/;
const CHANNEL_RE = /^[CGD][A-Z0-9]{6,}$/;
const THREAD_TS_RE = /^(?:\d{6,20}\.\d{6}|dm)$/;
const CONVERSATION_RE = /^([CGD][A-Z0-9]+)::(\d+\.\d+|dm)$/;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHECKPOINT_THREAD_RE =
  /^(slack-[CGD][A-Z0-9]+-(?:\d+\.\d+|dm))-[0-9a-f-]{36}$/;

const approvalGrantScope = new AsyncLocalStorage<Readonly<ApprovalGrant>>();
const clickerPrincipalScope =
  new AsyncLocalStorage<Readonly<ClickerPrincipal>>();

export function isPrivateDmChannel(channelId: string | undefined): boolean {
  return typeof channelId === "string" && /^D[A-Z0-9]{6,}$/.test(channelId);
}

/** Detect caller-controlled spoofing attempts for approval grant keys across case/punctuation. */
export function isApprovalAlias(key: string): boolean {
  return /^(?:reserved)?(?:trusted)?(?:notes?)?approval(?:grant)?$/.test(
    key.replace(/[^a-z]/gi, "").toLowerCase(),
  );
}

export function currentClickerPrincipal():
  | Readonly<ClickerPrincipal>
  | undefined {
  return clickerPrincipalScope.getStore();
}

export function currentApprovalGrant(): Readonly<ApprovalGrant> | undefined {
  return approvalGrantScope.getStore();
}

export function parseApprovalResume(value: unknown): ApprovalResumePayload {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Approval resume payload must be an object");
  }
  const raw = value as Record<string, unknown>;
  const allowed = new Set(["confirmed", "checkpoint_thread_id", "revision_id"]);
  for (const key of Object.keys(raw)) {
    if (!allowed.has(key)) {
      throw new Error(`Unexpected field in approval resume payload: ${key}`);
    }
  }
  if (typeof raw.confirmed !== "boolean") {
    throw new Error("Approval resume confirmed must be a boolean");
  }
  if (
    typeof raw.checkpoint_thread_id !== "string" ||
    raw.checkpoint_thread_id.length < 1 ||
    raw.checkpoint_thread_id.length > 256
  ) {
    throw new Error("Approval resume checkpoint_thread_id must be a non-empty string");
  }
  if (typeof raw.revision_id !== "string" || !UUID_RE.test(raw.revision_id)) {
    throw new Error("Approval resume revision_id must be a valid UUID");
  }
  return {
    confirmed: raw.confirmed,
    checkpoint_thread_id: raw.checkpoint_thread_id,
    revision_id: raw.revision_id,
  };
}

/** Bind the authenticated clicking human user for a ConfirmWrite block action. */
export async function withClickerPrincipal<T>(
  ctx: InteractionContextLike,
  callback: () => Promise<T>,
  options: { now?: () => Date } = {},
): Promise<T> {
  const key = ctx.thread.conversationKey;
  const conversation = CONVERSATION_RE.exec(typeof key === "string" ? key : "");
  if (
    ctx.platform !== "slack" ||
    ctx.actor?.kind !== "human" ||
    !conversation ||
    !USER_RE.test(ctx.actor.id) ||
    !CHANNEL_RE.test(conversation[1] ?? "") ||
    !THREAD_TS_RE.test(conversation[2] ?? "")
  ) {
    return callback();
  }
  const clicker: ClickerPrincipal = {
    schema_version: "agent_clicker_principal_v1",
    actor_user_id: ctx.actor.id,
    channel_id: conversation[1]!,
    thread_ts: conversation[2]!,
    action_id: ctx.action.id,
    observed_at: (options.now ? options.now() : new Date()).toISOString(),
  };
  return clickerPrincipalScope.run(Object.freeze(clicker), callback);
}

/**
 * Bind an authenticated, revision-scoped approval grant for the duration of one
 * click-triggered resume invocation.
 */
export async function withApprovalGrant<T>(
  ctx: InteractionContextLike,
  routing: ApprovalResumePayload,
  resolveWorkspaceId: () => Promise<string | undefined> | string | undefined,
  callback: () => Promise<T>,
  options: { now?: () => Date } = {},
): Promise<T> {
  const resume = parseApprovalResume(routing);
  const key = ctx.thread.conversationKey;
  const conversation = CONVERSATION_RE.exec(typeof key === "string" ? key : "");
  const expected =
    conversation && `slack-${conversation[1]}-${conversation[2]}-`;
  if (
    ctx.platform !== "slack" ||
    ctx.actor?.kind !== "human" ||
    !USER_RE.test(ctx.actor.id) ||
    !expected ||
    !resume.checkpoint_thread_id.startsWith(expected)
  ) {
    throw new Error("Approval grant has no authenticated conversation binding");
  }
  const workspaceId = await resolveWorkspaceId();
  if (!workspaceId || !WORKSPACE_RE.test(workspaceId)) {
    throw new Error("Approval grant requires a validated Slack workspace ID");
  }
  const grant: ApprovalGrant = {
    schema_version: "agent_approval_grant_v1",
    revision_id: resume.revision_id,
    checkpoint_thread_id: resume.checkpoint_thread_id,
    confirmed: resume.confirmed,
    workspace_id: workspaceId,
    actor_user_id: ctx.actor.id,
    channel_id: conversation[1]!,
    thread_ts: conversation[2]!,
    action_id: ctx.action.id,
    message_id: ctx.message.ref.id || null,
    observed_at: (options.now ? options.now() : new Date()).toISOString(),
  };
  return approvalGrantScope.run(Object.freeze(grant), callback);
}

/**
 * Build the reserved server-authenticated principal context entry, or undefined
 * when identity, workspace, or conversation binding is incomplete.
 */
export function buildTrustedPrincipalContext(args: {
  actor: ProviderActor | undefined;
  workspaceId: string | undefined;
  conversationKey: string | undefined;
  eventId?: string;
  now?: () => Date;
}): ContextEntry | undefined {
  const conversation = CONVERSATION_RE.exec(args.conversationKey ?? "");
  if (
    !args.workspaceId ||
    !WORKSPACE_RE.test(args.workspaceId) ||
    args.actor?.kind !== "human" ||
    !USER_RE.test(args.actor.id) ||
    !conversation
  ) {
    return undefined;
  }
  const principal: TrustedPrincipal = {
    schema_version: "agent_user_principal_v1",
    workspace_id: args.workspaceId,
    actor_user_id: args.actor.id,
    channel_id: conversation[1]!,
    thread_ts: conversation[2]!,
    event_id: args.eventId ?? "",
    issued_at: (args.now ? args.now() : new Date()).toISOString(),
  };
  return {
    description: TRUSTED_PRINCIPAL_CONTEXT,
    value: JSON.stringify(principal),
  };
}

export interface AgentRunParametersLike {
  context?: readonly ContextEntry[];
  forwardedProps?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface PreparedApprovalRun {
  threadId: string;
  threadKey: string | null;
  parameters: AgentRunParametersLike;
}

/**
 * Sanitize, hoist trusted principals, and enforce conversation-bound approval
 * resume routing on one agent run's parameters.
 */
export function prepareApprovalRun(
  currentThreadId: string,
  parameters: AgentRunParametersLike = {},
): PreparedApprovalRun {
  const cleanedContext = parameters.context?.filter(
    (entry) => !isApprovalAlias(entry.description),
  );
  const cleanedForwarded = Object.fromEntries(
    Object.entries(parameters.forwardedProps ?? {}).filter(
      ([key]) => !isApprovalAlias(key),
    ),
  );

  let nextContext = cleanedContext;
  let nextForwarded: Record<string, unknown> = cleanedForwarded;

  const principalIndex = (cleanedContext ?? []).findIndex(
    (entry) => entry.description === TRUSTED_PRINCIPAL_CONTEXT,
  );
  if (principalIndex >= 0 && cleanedContext) {
    const entry = cleanedContext[principalIndex];
    if (!entry) throw new Error("Trusted principal entry vanished");
    let principal: unknown = entry.value;
    if (typeof principal === "string") {
      try {
        principal = JSON.parse(principal);
      } catch {
        throw new Error("Trusted principal entry is not valid JSON");
      }
    }
    nextContext = cleanedContext.filter((_, idx) => idx !== principalIndex);
    nextForwarded = {
      ...nextForwarded,
      trusted_principal: principal,
    };
  }

  let resolvedThreadId = currentThreadId;
  const command = nextForwarded.command as
    | { resume?: Record<string, unknown> }
    | undefined;
  const resume = command?.resume;

  if (resume) {
    const grant = currentApprovalGrant();
    const isRevisionBound = "revision_id" in resume || grant !== undefined;
    if (isRevisionBound) {
      const parsed = parseApprovalResume(resume);
      if (
        !grant ||
        grant.revision_id !== parsed.revision_id ||
        grant.checkpoint_thread_id !== parsed.checkpoint_thread_id ||
        grant.confirmed !== parsed.confirmed
      ) {
        throw new Error(
          "Approval requires an authenticated click matching this revision",
        );
      }
    }
    if (!("checkpoint_thread_id" in resume)) {
      throw new Error(
        "This approval card has no saved graph identity; request a new approval",
      );
    }
    const target = resume.checkpoint_thread_id;
    const currentMatch = CHECKPOINT_THREAD_RE.exec(currentThreadId);
    const targetMatch =
      typeof target === "string" ? CHECKPOINT_THREAD_RE.exec(target) : null;
    if (!currentMatch || !targetMatch || currentMatch[1] !== targetMatch[1]) {
      throw new Error("Approval does not belong to this Slack conversation");
    }

    resolvedThreadId = target as string;
    const { checkpoint_thread_id: _routing, ...restResume } = resume;
    const resumeForwarded = isRevisionBound
      ? Object.fromEntries(
          Object.entries(nextForwarded).filter(
            ([key]) => key !== "trusted_principal" && key !== "trustedPrincipal",
          ),
        )
      : nextForwarded;
    const clicker = !isRevisionBound ? currentClickerPrincipal() : undefined;

    if (isRevisionBound && nextContext) {
      nextContext = nextContext.filter(
        (entry) => entry.description !== TRUSTED_PRINCIPAL_CONTEXT,
      );
    }
    nextForwarded = {
      ...resumeForwarded,
      ...(isRevisionBound ? { approval_grant: grant } : {}),
      ...(clicker ? { clicker_principal: clicker } : {}),
      command: { ...command, resume: isRevisionBound ? resume : restResume },
    };
  }

  return {
    threadId: resolvedThreadId,
    threadKey: slackThreadKeyOfThreadId(resolvedThreadId),
    parameters: {
      ...parameters,
      ...(nextContext !== undefined ? { context: nextContext } : {}),
      forwardedProps: nextForwarded,
    },
  };
}

export interface RunAgentExecutor<TResult> {
  (threadId: string, parameters: AgentRunParametersLike): Promise<TResult>;
}

/**
 * Guard one agent turn with approval validation, principal hoisting, and
 * `finally`-safe registration inside `AgentRunRegistry` for live stop support.
 */
export async function executeGuardedApprovalRun<TResult>(args: {
  threadId: string;
  parameters?: AgentRunParametersLike;
  agent: StoppableAgent;
  agentRuns?: AgentRunRegistry;
  execute: RunAgentExecutor<TResult>;
}): Promise<TResult> {
  const prepared = prepareApprovalRun(args.threadId, args.parameters);
  if (args.agentRuns && prepared.threadKey) {
    args.agentRuns.register(prepared.threadKey, args.agent);
  }
  try {
    return await args.execute(prepared.threadId, prepared.parameters);
  } finally {
    if (args.agentRuns && prepared.threadKey) {
      args.agentRuns.unregister(prepared.threadKey, args.agent);
    }
  }
}
