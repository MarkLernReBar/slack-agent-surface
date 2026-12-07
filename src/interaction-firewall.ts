/**
 * Pre-sink deterministic interaction firewall for Slack agent surfaces.
 *
 * Registers ahead of a Slack interaction sink and enforces four deterministic rules:
 *
 *   1. HITL isolation: actions under `<namespace>.hitl.` or `confirm_write` bypass
 *      debouncing and pass directly to the human-in-the-loop handler untouched.
 *   2. Passthrough: action IDs outside the configured action prefixes fall through
 *      with `handled: false, outcome: "passthrough"`.
 *   3. Double-tap debounce: duplicate clicks on the same `(actor, action, intent)`
 *      triple within `lockWindowMs` (default 1000ms) are absorbed so mobile retries
 *      do not double-execute mutations.
 *   4. Stale-intent recovery: stateful mutations (`approve`, `undo`, `edit`) whose
 *      `intent_id` vanished after a deploy or restart emit one clean recovery message
 *      (`stale_intent`) instead of throwing unhandled errors.
 */

export const DEFAULT_ACTION_NAMESPACE = "agent";

const DEFAULT_ACTION_VERBS = [
  "approve",
  "edit",
  "open",
  "undo",
  "nav",
  "feedback",
  "workflow",
  "home",
] as const;

const DEFAULT_STATEFUL_VERBS = ["approve", "undo", "edit"] as const;

export function buildActionPrefixes(
  namespace: string = DEFAULT_ACTION_NAMESPACE,
): readonly string[] {
  const clean = namespace.replace(/\.+$/, "");
  return DEFAULT_ACTION_VERBS.map((verb) => `${clean}.${verb}.`);
}

export function buildHitlPrefixes(
  namespace: string = DEFAULT_ACTION_NAMESPACE,
): readonly string[] {
  const clean = namespace.replace(/\.+$/, "");
  return [`${clean}.hitl.`, "confirm_write"];
}

export function buildStatefulPrefixes(
  namespace: string = DEFAULT_ACTION_NAMESPACE,
): readonly string[] {
  const clean = namespace.replace(/\.+$/, "");
  return DEFAULT_STATEFUL_VERBS.map((verb) => `${clean}.${verb}.`);
}

export const DEFAULT_FIREWALL_ACTION_PREFIXES: readonly string[] = buildActionPrefixes();
export const DEFAULT_HITL_ACTION_PREFIXES: readonly string[] = buildHitlPrefixes();
export const DEFAULT_STATEFUL_MUTATION_PREFIXES: readonly string[] = buildStatefulPrefixes();

export function isFirewallAction(
  actionId: string | undefined,
  prefixes: readonly string[] = DEFAULT_FIREWALL_ACTION_PREFIXES,
): boolean {
  if (typeof actionId !== "string" || actionId.length === 0) return false;
  return prefixes.some((prefix) => actionId.startsWith(prefix));
}

export function isHitlAction(
  actionId: string | undefined,
  prefixes: readonly string[] = DEFAULT_HITL_ACTION_PREFIXES,
): boolean {
  if (typeof actionId !== "string" || actionId.length === 0) return false;
  return prefixes.some((prefix) => actionId.startsWith(prefix));
}

export interface FirewallIntentPayload {
  intent_id?: string;
  action?: string;
  target_id?: string;
  snapshot_rev?: string;
  engine?: string;
  view?: string;
  [key: string]: unknown;
}

export interface FirewallInteractionEvent {
  actionId: string;
  value?: string;
  actorId: string;
  channelId?: string;
  threadTs?: string;
  triggerId?: string;
  messageTs?: string;
  raw?: unknown;
}

export type FirewallOutcome =
  | "dispatched"
  | "debounced"
  | "stale_intent"
  | "hitl_passthrough"
  | "passthrough"
  | "unauthorized"
  | "error";

export interface FirewallResult {
  handled: boolean;
  outcome: FirewallOutcome;
  message?: string;
}

export interface FirewallHandlerResult {
  status: "ok" | "stale_intent" | "unauthorized" | "error";
  message?: string;
}

export interface InteractionFirewallOptions {
  /** Action namespace prefix (default `"agent"` -> `"agent.approve."`, `"agent.hitl."`, etc.). */
  namespace?: string;
  /** Override the exact managed action prefixes instead of deriving them from `namespace`. */
  actionPrefixes?: readonly string[];
  /** Override the exact HITL bypass prefixes instead of deriving them from `namespace`. */
  hitlPrefixes?: readonly string[];
  /** Override the exact stateful mutation prefixes checked for stale intents. */
  statefulPrefixes?: readonly string[];
  /** Debounce window in milliseconds (default 1000). */
  lockWindowMs?: number;
  /** Clock function for deterministic testing (default `Date.now`). */
  now?: () => number;
  /** Recovery message returned when a stateful intent expired across a deploy or restart. */
  staleIntentMessage?: string;
  resolveIntent?: (
    intentId: string,
  ) =>
    | Promise<Record<string, unknown> | null>
    | Record<string, unknown>
    | null;
  onAction: (
    event: FirewallInteractionEvent,
    payload: FirewallIntentPayload,
    storedIntent?: Record<string, unknown> | null,
  ) => Promise<FirewallHandlerResult>;
  onStaleIntent?: (
    event: FirewallInteractionEvent,
    payload: FirewallIntentPayload,
  ) => Promise<void> | void;
  onDebounced?: (event: FirewallInteractionEvent) => Promise<void> | void;
}

export const DEFAULT_STALE_INTENT_MESSAGE =
  "This action expired after a restart or update. Refresh the card to continue.";

/**
 * Parse a Slack action `value` string. Accepts either a JSON object or a bare
 * opaque intent ID string. Never throws; malformed JSON and empty values yield `{}`.
 */
export function parseIntentPayload(
  rawValue: string | undefined,
): FirewallIntentPayload {
  if (typeof rawValue !== "string") return {};
  const trimmed = rawValue.trim();
  if (trimmed.length === 0) return {};
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as FirewallIntentPayload;
      }
      return {};
    } catch {
      return {};
    }
  }
  return { intent_id: trimmed };
}

export interface InteractionFirewall {
  intercept(event: FirewallInteractionEvent): Promise<FirewallResult>;
  clearLocks(): void;
}

export function createInteractionFirewall(
  options: InteractionFirewallOptions,
): InteractionFirewall {
  const namespace = options.namespace ?? DEFAULT_ACTION_NAMESPACE;
  const actionPrefixes = options.actionPrefixes ?? buildActionPrefixes(namespace);
  const hitlPrefixes = options.hitlPrefixes ?? buildHitlPrefixes(namespace);
  const statefulPrefixes =
    options.statefulPrefixes ?? buildStatefulPrefixes(namespace);
  const staleIntentMessage =
    options.staleIntentMessage ?? DEFAULT_STALE_INTENT_MESSAGE;
  const lockWindowMs = options.lockWindowMs ?? 1000;
  const now = options.now ?? (() => Date.now());
  const locks = new Map<string, number>();

  const prune = (): void => {
    if (locks.size <= 500) return;
    const cutoff = now() - lockWindowMs;
    for (const [key, seenAt] of locks) {
      if (seenAt < cutoff) locks.delete(key);
    }
  };

  const intercept = async (
    event: FirewallInteractionEvent,
  ): Promise<FirewallResult> => {
    // Rule 1: HITL actions bypass debouncing and firewall dispatch completely.
    if (isHitlAction(event.actionId, hitlPrefixes)) {
      return { handled: false, outcome: "hitl_passthrough" };
    }

    // Rule 2: unmanaged action IDs pass through to the downstream sink.
    if (!isFirewallAction(event.actionId, actionPrefixes)) {
      return { handled: false, outcome: "passthrough" };
    }

    const payload = parseIntentPayload(event.value);

    // Rule 3: debounce identical (actor, action, intent) clicks inside lockWindowMs.
    const lockKey = `${event.actorId}::${event.actionId}::${
      payload.intent_id ?? event.messageTs ?? ""
    }`;
    const tick = now();
    const lastSeen = locks.get(lockKey);
    if (typeof lastSeen === "number" && tick - lastSeen < lockWindowMs) {
      if (options.onDebounced) {
        try {
          await options.onDebounced(event);
        } catch {
          // Observer errors must not break debounce suppression.
        }
      }
      return { handled: true, outcome: "debounced" };
    }
    locks.set(lockKey, tick);
    prune();

    // Rule 4: recover expired stateful intents cleanly after deploys or restarts.
    let storedIntent: Record<string, unknown> | null = null;
    if (
      typeof payload.intent_id === "string" &&
      payload.intent_id.length > 0 &&
      options.resolveIntent
    ) {
      try {
        storedIntent = (await options.resolveIntent(payload.intent_id)) ?? null;
      } catch {
        storedIntent = null;
      }
      if (storedIntent === null) {
        const isStateful = statefulPrefixes.some((prefix) =>
          event.actionId.startsWith(prefix),
        );
        if (isStateful) {
          if (options.onStaleIntent) {
            try {
              await options.onStaleIntent(event, payload);
            } catch {
              // Recovery observer failures must not turn stale recovery into a crash.
            }
          }
          return {
            handled: true,
            outcome: "stale_intent",
            message: staleIntentMessage,
          };
        }
      }
    }

    // Rule 5: dispatch to the caller's handler and map outcomes cleanly.
    try {
      const result = await options.onAction(event, payload, storedIntent);
      switch (result.status) {
        case "ok":
          return {
            handled: true,
            outcome: "dispatched",
            ...(result.message ? { message: result.message } : {}),
          };
        case "stale_intent": {
          if (options.onStaleIntent) {
            try {
              await options.onStaleIntent(event, payload);
            } catch {
              // Outcome is already stale_intent.
            }
          }
          return {
            handled: true,
            outcome: "stale_intent",
            message: result.message ?? staleIntentMessage,
          };
        }
        case "unauthorized":
          return {
            handled: true,
            outcome: "unauthorized",
            ...(result.message ? { message: result.message } : {}),
          };
        case "error":
          return {
            handled: true,
            outcome: "error",
            ...(result.message ? { message: result.message } : {}),
          };
        default: {
          const _exhaustive: never = result.status;
          return {
            handled: true,
            outcome: "error",
            message: `Unexpected handler status: ${String(_exhaustive)}`,
          };
        }
      }
    } catch (err) {
      return {
        handled: true,
        outcome: "error",
        message: err instanceof Error ? err.message : String(err),
      };
    }
  };

  return {
    intercept,
    clearLocks(): void {
      locks.clear();
    },
  };
}
