/**
 * Humanized tool-step narration and contextual follow-up prompt generation.
 *
 * Raw tool names never reach readers: unregistered tools fall back to neutral
 * wording ("Working" / "Finished a step" / "A step did not go through").
 * Entity names are interpolated only when they match a caller-registered allowlist
 * so untrusted model arguments are never echoed into Slack progress rows.
 */

export interface ToolUse {
  name: string;
  args: Readonly<Record<string, unknown>>;
}

export interface StepWording {
  doing: string;
  done: string;
  failed: string;
}

export type StepVerb =
  | "read"
  | "check"
  | "search"
  | "count"
  | "recall"
  | "save"
  | "forget"
  | "prepare"
  | "plan"
  | "handle";

const VERBS: Readonly<
  Record<StepVerb, readonly [doing: string, done: string, failed: string]>
> = {
  read: ["Reading", "Read", "Could not read"],
  check: ["Checking", "Checked", "Could not check"],
  search: ["Searching", "Searched", "Could not search"],
  count: ["Counting", "Counted", "Could not count"],
  recall: ["Recalling", "Recalled", "Could not recall"],
  save: ["Saving", "Saved", "Could not save"],
  forget: ["Forgetting", "Forgot", "Could not forget"],
  prepare: ["Preparing", "Prepared", "Could not prepare"],
  plan: ["Planning", "Planned", "Could not plan"],
  // Write steps may pause for approval; finished wording claims only that the step ran.
  handle: ["Working on", "Finished the step for", "Did not finish the step for"],
};

export interface StepPrefixRule {
  readonly prefix: string;
  readonly changePattern?: RegExp;
  readonly readVerb?: StepVerb;
  readonly changeVerb?: StepVerb;
  readonly subject: string;
}

export interface FollowupOfferTemplate {
  readonly template: string;
  readonly answeredBy: readonly string[];
}

export interface StepLabelerConfig {
  /** Allowed entity aliases (normalized alphanumeric lowercase -> display name). */
  entities?: Readonly<Record<string, string>>;
  /** Argument keys checked to identify a registered entity (default `["tenant", "account", "workspace", "client"]`). */
  entityArgKeys?: readonly string[];
  /** Fallback possessive phrase when no registered entity matches (default `"the account's"`). */
  fallbackPossessive?: string;
  /** Map from tool name to `[verb, template]`, where `{entity}` is replaced by `<Name>'s` or `fallbackPossessive`. */
  steps?: Readonly<Record<string, readonly [StepVerb, string]>>;
  /** Prefix rules for families of tools sharing one domain subject. */
  prefixRules?: readonly StepPrefixRule[];
  /** Follow-up prompt templates using `{entity}` (capped at `maxFollowups`). */
  followupOffers?: readonly FollowupOfferTemplate[];
  /** Maximum follow-up prompts offered under one answer (default 3). */
  maxFollowups?: number;
}

export const DEFAULT_ENTITY_ARG_KEYS: readonly string[] = [
  "tenant",
  "account",
  "workspace",
  "client",
];

export const DEFAULT_STEPS: Readonly<
  Record<string, readonly [StepVerb, string]>
> = {
  read_account_status: ["read", "{entity} account status"],
  read_service_health: ["check", "{entity} service status"],
  read_error_logs: ["check", "{entity} error logs"],
  read_sync_issues: ["check", "{entity} sync and webhook failures"],
  read_docs: ["read", "documentation"],
  search_docs: ["search", "documentation"],
  search_knowledge: ["search", "knowledge base"],
  read_calendar: ["check", "the calendar"],
  read_drive: ["check", "Drive"],
  read_slack: ["check", "Slack"],
  read_tickets: ["check", "tickets"],
  search_meeting_notes: ["search", "meeting notes"],
  web_search: ["search", "the web"],
  read_user_preferences: ["recall", "your saved preferences"],
  remember_user_preference: ["save", "your preference"],
  forget_user_preferences: ["forget", "your preference"],
  create_tasks: ["handle", "the tasks"],
  write_note: ["handle", "the note"],
  record_decision: ["handle", "the decision"],
  write_todos: ["plan", "the work"],
};

export const MAX_FOLLOWUPS = 3;

export const ERROR_OPENINGS: readonly string[] = [
  "ERROR [",
  "The tool refused the request:",
  "The tool refused these arguments:",
  "The read rejected invalid arguments.",
  "This looks like a secret or credential.",
  "An internal error occurred and was logged.",
];

export const DID_NOT_GO_THROUGH_STATUSES: ReadonlySet<string> = new Set([
  "error",
  "fail",
  "failed",
  "pending_block",
  "refused",
  "rejected",
  "rejected_before_effect",
  "stale",
  "stale_revision",
  "unknown",
  "unknown_block",
  "unavailable",
  "forbidden",
  "not_connected",
  "rate_limited",
  "throttled",
  "cannot_run",
  "blocked",
  "busy",
  "invalid",
  "invalid_query",
  "invalid_request",
  "invalid_source",
  "unsupported",
  "timeout",
  "Timeout",
]);

function worded(verb: StepVerb, subject: string): StepWording {
  const [doing, done, failed] = VERBS[verb];
  return {
    doing: `${doing} ${subject}`,
    done: `${done} ${subject}`,
    failed: `${failed} ${subject}`,
  };
}

function normalizeEntityKey(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, "");
}

export interface StepLabeler {
  entityOf(args: Readonly<Record<string, unknown>>): string | undefined;
  stepWording(use: ToolUse): StepWording;
  followupsFor(uses: readonly ToolUse[]): string[];
}

export function createStepLabeler(config: StepLabelerConfig = {}): StepLabeler {
  const entityMap: Record<string, string> = {};
  for (const [alias, display] of Object.entries(config.entities ?? {})) {
    entityMap[normalizeEntityKey(alias)] = display;
  }
  const argKeys = config.entityArgKeys ?? DEFAULT_ENTITY_ARG_KEYS;
  const fallbackPossessive = config.fallbackPossessive ?? "the account's";
  const steps = config.steps ?? DEFAULT_STEPS;
  const prefixRules = config.prefixRules ?? [];
  const followupOffers = config.followupOffers ?? [];
  const maxFollowups = config.maxFollowups ?? MAX_FOLLOWUPS;

  const entityOf = (
    args: Readonly<Record<string, unknown>>,
  ): string | undefined => {
    for (const key of argKeys) {
      const value = args[key];
      if (typeof value !== "string") continue;
      const matched = entityMap[normalizeEntityKey(value)];
      if (matched) return matched;
    }
    return undefined;
  };

  const stepWording = (use: ToolUse): StepWording => {
    const step = steps[use.name];
    if (step) {
      const entity = entityOf(use.args);
      const possessive = entity ? `${entity}'s` : fallbackPossessive;
      return worded(step[0], step[1].replaceAll("{entity}", possessive));
    }
    for (const rule of prefixRules) {
      if (use.name.startsWith(rule.prefix)) {
        const isChange = rule.changePattern?.test(use.name) ?? false;
        const verb: StepVerb = isChange
          ? (rule.changeVerb ?? "handle")
          : (rule.readVerb ?? "check");
        return worded(verb, rule.subject);
      }
    }
    return {
      doing: "Working",
      done: "Finished a step",
      failed: "A step did not go through",
    };
  };

  const followupsFor = (uses: readonly ToolUse[]): string[] => {
    const entities = new Set(
      uses
        .map((use) => entityOf(use.args))
        .filter((name): name is string => Boolean(name)),
    );
    if (entities.size !== 1) return [];
    const [entity] = [...entities];
    if (!entity) return [];
    const used = new Set(uses.map((use) => use.name));
    return followupOffers
      .filter((offer) => !offer.answeredBy.some((tool) => used.has(tool)))
      .map((offer) => offer.template.replaceAll("{entity}", entity))
      .slice(0, maxFollowups);
  };

  return { entityOf, stepWording, followupsFor };
}

const defaultLabeler = createStepLabeler();

export function stepWording(use: ToolUse): StepWording {
  return defaultLabeler.stepWording(use);
}

/** Return true when a tool result string indicates refusal, failure, or unavailability. */
export function didNotGoThrough(
  result: unknown,
  options: {
    errorOpenings?: readonly string[];
    failureStatuses?: ReadonlySet<string>;
  } = {},
): boolean {
  if (typeof result !== "string") return false;
  const openings = options.errorOpenings ?? ERROR_OPENINGS;
  const statuses = options.failureStatuses ?? DID_NOT_GO_THROUGH_STATUSES;
  const text = result.trimStart();
  if (openings.some((opening) => text.startsWith(opening))) return true;
  if (!text.startsWith("{")) return false;
  try {
    const status = (JSON.parse(text) as { status?: unknown }).status;
    return typeof status === "string" && statuses.has(status);
  } catch {
    return false;
  }
}
