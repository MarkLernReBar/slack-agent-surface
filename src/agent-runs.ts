/**
 * Live-run registry and conversation-key parsing for Slack agent sessions.
 *
 * Adapters often isolate each turn on a cloned agent instance. Registering the
 * active clone inside the turn's lifecycle and unregistering in a `finally` block
 * guarantees that a Slack stop button aborts the exact streaming instance and fails
 * closed once the turn finishes.
 */

export interface StoppableAgent {
  abortRun(): void;
}

export interface AgentRunRegistry {
  /** Record the agent currently running for this thread key. */
  register(threadKey: string, agent: StoppableAgent): void;
  /** Remove the agent only if it is still the registered instance for this key. */
  unregister(threadKey: string, agent: StoppableAgent): void;
  /** Return the live agent for this thread key, if any. */
  get(threadKey: string): StoppableAgent | undefined;
  /** Record that a genuine stop was requested for this thread key. */
  markStopped(threadKey: string): void;
  /** Consume a pending stop mark once; returns false when no stop was recorded. */
  consumeStopped(threadKey: string): boolean;
}

export function createAgentRunRegistry(): AgentRunRegistry {
  const running = new Map<string, StoppableAgent>();
  const stopped = new Set<string>();
  return {
    register(threadKey, agent) {
      running.set(threadKey, agent);
    },
    unregister(threadKey, agent) {
      if (running.get(threadKey) === agent) running.delete(threadKey);
    },
    get(threadKey) {
      return running.get(threadKey);
    },
    markStopped(threadKey) {
      stopped.add(threadKey);
    },
    consumeStopped(threadKey) {
      if (!stopped.has(threadKey)) return false;
      stopped.delete(threadKey);
      return true;
    },
  };
}

/** Build the canonical `<channelId>::<scope>` conversation key. */
export function conversationKeyOf(args: {
  channelId: string;
  scope: string;
}): string {
  return `${args.channelId}::${args.scope}`;
}

/**
 * Parse a threadId of the form `slack-<channelId>-<threadTs|dm>-<uuid>` back
 * into its `<channelId>::<threadTs|dm>` conversation key. Returns null for any
 * other format so callers fail closed.
 */
export function slackThreadKeyOfThreadId(
  threadId: string | undefined,
): string | null {
  const match =
    /^slack-([CGD][A-Z0-9]+)-(\d+\.\d+|dm)-[0-9a-f-]{36}$/.exec(threadId ?? "");
  const channelId = match?.[1];
  const threadTs = match?.[2];
  return channelId && threadTs ? `${channelId}::${threadTs}` : null;
}

/** Split a `<channelId>::<threadTs|dm>` conversation key into its components. */
export function parseSlackThreadKey(
  threadKey: string | undefined,
): { channelId: string; threadTs: string } | null {
  const match = /^([CGD][A-Z0-9]+)::(\d+\.\d+|dm)$/.exec(threadKey ?? "");
  const channelId = match?.[1];
  const threadTs = match?.[2];
  return channelId && threadTs ? { channelId, threadTs } : null;
}
