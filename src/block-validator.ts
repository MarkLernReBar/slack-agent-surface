/**
 * Deterministic Slack Block Kit validator and configurable copy-leak scanner.
 *
 * Enforces eight live-verified Slack API constraints that otherwise fail whole
 * with opaque HTTP 400 errors, plus a caller-configurable scanner that prevents
 * internal codes, field names, or forbidden terms from reaching visible copy.
 *
 * Pure and non-throwing: returns structured errors, warnings, and surface limits.
 */

export type SlackSurface = "message" | "modal" | "home";

/** Soft attention ceilings that emit warnings (or errors when `enforceSoftLimit` is set). */
export const SURFACE_SOFT_BLOCK_LIMITS: Record<SlackSurface, number> = {
  message: 30,
  modal: 80,
  home: 80,
};

/** Hard Slack API ceilings above which Slack rejects the entire payload. */
export const SURFACE_HARD_BLOCK_LIMITS: Record<SlackSurface, number> = {
  message: 50,
  modal: 100,
  home: 100,
};

export const MAX_CAROUSEL_CARDS = 10;
export const MAX_DATA_TABLE_ROWS = 201;
export const MAX_PLAN_MILESTONES = 6;

export interface ForbiddenTermRule {
  readonly pattern: RegExp;
  readonly message: string;
}

export type ForbiddenTermInput = ForbiddenTermRule | string;

export interface BlockValidationIssue {
  code: string;
  severity: "error" | "warning";
  path: string;
  message: string;
}

export interface BlockValidationResult {
  ok: boolean;
  errors: BlockValidationIssue[];
  warnings: BlockValidationIssue[];
  blockCount: number;
  softLimit: number;
  hardLimit: number;
}

export interface ValidateBlocksOptions {
  surface: SlackSurface;
  hasAccent?: boolean;
  /** Enable visible-copy scanning against `forbiddenTerms` (default true). */
  checkForbiddenTerms?: boolean;
  /** Custom forbidden terms to reject in reader-visible text (defaults to `DEFAULT_FORBIDDEN_TERMS`). */
  forbiddenTerms?: readonly ForbiddenTermInput[];
  /** Custom regex for raw tool names forbidden in plan task titles. */
  rawToolNamePattern?: RegExp;
  /** Promote soft block-limit warnings into errors (default false). */
  enforceSoftLimit?: boolean;
}

const RICH_BLOCK_TYPES: ReadonlySet<string> = new Set<string>([
  "data_table",
  "data_visualization",
  "plan",
  "carousel",
  "container",
]);

/** Default pattern catching snake_case internal tool names leaked into plan task titles. */
export const DEFAULT_RAW_TOOL_NAME_PATTERN =
  /\b(?:read|fetch|query|search|list|create|update|delete|run|exec|invoke)_[a-z][a-z0-9_]+\b/i;

/**
 * Non-literal content forbidden in Slack table cells: `<https://...|label>` links,
 * bare `https://...` URLs, and `*...*` markdown emphasis.
 */
const TABLE_FORBIDDEN_IN_CELL_RE =
  /<https?:\/\/[^|>]+\|[^>]+>|https?:\/\/\S+|\*[^*\n]+\*/;

/**
 * Structural keys carrying control identifiers rather than reader-visible copy.
 * The leak scanner skips these keys so internal `block_id` or `action_id` values
 * do not generate false positives.
 */
const NON_VISIBLE_STRING_KEYS: ReadonlySet<string> = new Set<string>([
  "type",
  "block_id",
  "action_id",
  "task_id",
  "id",
  "style",
  "icon",
  "image_url",
  "title_url",
  "video_url",
  "thumbnail_url",
  "slack_file",
  "dispatch_action_config",
  "trigger_actions_on",
  "initial_date",
  "initial_time",
  "initial_date_time",
]);

/**
 * Generic default leak patterns catching common internal engineering tokens.
 * Pass `forbiddenTerms` in `ValidateBlocksOptions` to supply application-specific deny-lists.
 */
export const DEFAULT_FORBIDDEN_TERMS: readonly ForbiddenTermRule[] = [
  { pattern: /\bARCH-\d+\b/, message: "architecture ticket reference (ARCH-N)" },
  { pattern: /\bsnapshot_rev\b/, message: "internal field snapshot_rev" },
  { pattern: /\bcheckpoint_thread_id\b/, message: "internal field checkpoint_thread_id" },
  { pattern: /\[INTERNAL\]/i, message: "internal tag [INTERNAL]" },
  { pattern: /\b(?:TODO|FIXME):/, message: "draft marker (TODO/FIXME)" },
];

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeForbiddenTerms(
  terms: readonly ForbiddenTermInput[],
): readonly ForbiddenTermRule[] {
  return terms.map((entry) =>
    typeof entry === "string"
      ? {
          pattern: new RegExp(`\\b${escapeRegExp(entry)}\\b`, "i"),
          message: `forbidden term ${entry}`,
        }
      : entry,
  );
}

/**
 * Scan one string against the supplied (or default) forbidden-term rules.
 * Returns human-readable descriptions of every match, or `[]` when clean.
 */
export function scanForbiddenSlackCopy(
  text: string,
  forbiddenTerms: readonly ForbiddenTermInput[] = DEFAULT_FORBIDDEN_TERMS,
): string[] {
  if (typeof text !== "string" || text.length === 0) return [];
  const rules = normalizeForbiddenTerms(forbiddenTerms);
  const hits: string[] = [];
  for (const { pattern, message } of rules) {
    if (pattern.test(text)) hits.push(message);
  }
  return hits;
}

function collectContainerChildren(
  block: Record<string, unknown>,
): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const slot of [block.blocks, block.children]) {
    if (!Array.isArray(slot)) continue;
    for (const child of slot) {
      if (child && typeof child === "object" && !Array.isArray(child)) {
        out.push(child as Record<string, unknown>);
      }
    }
  }
  return out;
}

function extractCellText(cell: unknown): string {
  if (!cell || typeof cell !== "object") return "";
  const obj = cell as Record<string, unknown>;
  return typeof obj.text === "string" ? obj.text : "";
}

interface VisibleString {
  readonly text: string;
  readonly path: string;
}

function walkVisibleStrings(
  node: unknown,
  path: string,
  out: VisibleString[],
): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) =>
      walkVisibleStrings(item, `${path}[${index}]`, out),
    );
    return;
  }
  if (node === null || typeof node !== "object") return;
  const obj = node as Record<string, unknown>;
  for (const [key, value] of Object.entries(obj)) {
    if (typeof value === "string") {
      if (NON_VISIBLE_STRING_KEYS.has(key)) continue;
      out.push({ text: value, path: `${path}.${key}` });
    } else if (value !== null && typeof value === "object") {
      walkVisibleStrings(value, `${path}.${key}`, out);
    }
  }
}

function collectVisibleStrings(
  node: unknown,
  path: string,
): readonly VisibleString[] {
  const out: VisibleString[] = [];
  walkVisibleStrings(node, path, out);
  return out;
}

/**
 * Validate a Slack block array against eight live-verified Block Kit constraints
 * plus configurable visible-copy leak rules. Never throws.
 */
export function validateSlackBlocks(
  blocks: readonly Record<string, unknown>[],
  options: ValidateBlocksOptions,
): BlockValidationResult {
  const {
    surface,
    hasAccent,
    enforceSoftLimit = false,
    forbiddenTerms = DEFAULT_FORBIDDEN_TERMS,
    rawToolNamePattern = DEFAULT_RAW_TOOL_NAME_PATTERN,
  } = options;
  const checkForbiddenTerms = options.checkForbiddenTerms !== false;

  const errors: BlockValidationIssue[] = [];
  const warnings: BlockValidationIssue[] = [];
  const blockCount = blocks.length;
  const softLimit = SURFACE_SOFT_BLOCK_LIMITS[surface];
  const hardLimit = SURFACE_HARD_BLOCK_LIMITS[surface];

  let hasTopLevelPlan = false;
  let hasStandaloneTaskCard = false;

  blocks.forEach((block, index) => {
    const type = typeof block.type === "string" ? block.type : "";

    if (type === "plan") hasTopLevelPlan = true;
    if (type === "task_card") hasStandaloneTaskCard = true;

    // C1: plan.title must be a bare non-empty string, never a Slack text object.
    if (type === "plan") {
      const title = block.title;
      const titleIsString =
        typeof title === "string" && title.trim().length > 0;
      if (!titleIsString) {
        errors.push({
          code: "C1_PLAN_TITLE_NOT_STRING",
          severity: "error",
          path: `blocks[${index}].title`,
          message:
            "plan.title must be a bare non-empty string, not a Slack text object.",
        });
      }
    }

    // C4: alert blocks are valid on modal and home surfaces only.
    if (type === "alert" && surface === "message") {
      errors.push({
        code: "C4_ALERT_FORBIDDEN_IN_MESSAGE",
        severity: "error",
        path: `blocks[${index}]`,
        message:
          "alert blocks are only allowed on modal or home surfaces, never messages.",
      });
    }

    // C5: message-surface input blocks must set dispatch_action: true.
    if (
      type === "input" &&
      surface === "message" &&
      block.dispatch_action !== true
    ) {
      errors.push({
        code: "C5_MESSAGE_INPUT_MISSING_DISPATCH",
        severity: "error",
        path: `blocks[${index}].dispatch_action`,
        message:
          "message-surface input blocks must set dispatch_action: true or their values are lost on click.",
      });
    }

    // C2: container forbids data_table, data_visualization, and markdown children.
    if (type === "container") {
      const children = collectContainerChildren(block);
      children.forEach((child, childIndex) => {
        const childType = typeof child.type === "string" ? child.type : "";
        if (
          childType === "data_table" ||
          childType === "data_visualization" ||
          childType === "markdown"
        ) {
          errors.push({
            code: "C2_CONTAINER_INVALID_CHILD",
            severity: "error",
            path: `blocks[${index}].children[${childIndex}]`,
            message: `container may not hold a ${childType} block; place it as a top-level sibling.`,
          });
        }
      });
    }

    // C3: table and data_table cells must be literal raw_text with no markdown or links.
    if (type === "table" || type === "data_table") {
      const rows = Array.isArray(block.rows) ? block.rows : [];
      rows.forEach((row, rowIndex) => {
        if (!Array.isArray(row)) return;
        row.forEach((cell, cellIndex) => {
          const text = extractCellText(cell);
          if (text.length === 0) return;
          if (TABLE_FORBIDDEN_IN_CELL_RE.test(text)) {
            errors.push({
              code: "C3_TABLE_CELL_MARKDOWN_OR_LINK",
              severity: "error",
              path: `blocks[${index}].rows[${rowIndex}][${cellIndex}]`,
              message:
                "table cells must be literal raw_text: no markdown emphasis and no links.",
            });
          }
        });
      });

      if (type === "data_table" && rows.length > MAX_DATA_TABLE_ROWS) {
        errors.push({
          code: "C8_BLOCK_LIMIT_EXCEEDED",
          severity: "error",
          path: `blocks[${index}].rows`,
          message: `data_table may contain at most ${MAX_DATA_TABLE_ROWS} rows (got ${rows.length}).`,
        });
      }
    }

    // C6: plan milestone cap and raw tool-name prevention.
    if (type === "plan") {
      const tasks = Array.isArray(block.tasks) ? block.tasks : [];
      if (tasks.length > MAX_PLAN_MILESTONES) {
        errors.push({
          code: "C6_PLAN_TOO_MANY_MILESTONES",
          severity: "error",
          path: `blocks[${index}].tasks`,
          message: `plan may contain at most ${MAX_PLAN_MILESTONES} tasks (got ${tasks.length}).`,
        });
      }
      tasks.forEach((task, taskIndex) => {
        if (!task || typeof task !== "object") return;
        const taskTitle = (task as { title?: unknown }).title;
        if (
          typeof taskTitle === "string" &&
          rawToolNamePattern.test(taskTitle)
        ) {
          errors.push({
            code: "C6_PLAN_RAW_TOOL_NAME",
            severity: "error",
            path: `blocks[${index}].tasks[${taskIndex}].title`,
            message:
              "plan task title leaks a raw internal tool name; rewrite it in reader language.",
          });
        }
      });
    }

    // C8: carousel card cap (max 10).
    if (type === "carousel") {
      const cards = Array.isArray(block.elements)
        ? block.elements
        : Array.isArray(block.cards)
          ? block.cards
          : [];
      if (cards.length > MAX_CAROUSEL_CARDS) {
        errors.push({
          code: "C8_BLOCK_LIMIT_EXCEEDED",
          severity: "error",
          path: `blocks[${index}].elements`,
          message: `carousel may contain at most ${MAX_CAROUSEL_CARDS} cards (got ${cards.length}).`,
        });
      }
    }

    // C8: data_visualization title (50) and label (20) caps.
    if (type === "data_visualization") {
      const title = typeof block.title === "string" ? block.title : "";
      if (title.length > 50) {
        errors.push({
          code: "C8_BLOCK_LIMIT_EXCEEDED",
          severity: "error",
          path: `blocks[${index}].title`,
          message: "data_visualization title must be at most 50 characters.",
        });
      }

      const chart =
        block.chart && typeof block.chart === "object"
          ? (block.chart as Record<string, unknown>)
          : {};
      const series = Array.isArray(chart.series) ? chart.series : [];
      series.forEach((rawSeries, seriesIndex) => {
        if (!rawSeries || typeof rawSeries !== "object") return;
        const name = (rawSeries as { name?: unknown }).name;
        if (typeof name === "string" && name.length > 20) {
          errors.push({
            code: "C8_BLOCK_LIMIT_EXCEEDED",
            severity: "error",
            path: `blocks[${index}].chart.series[${seriesIndex}].name`,
            message: "series name must be at most 20 characters.",
          });
        }
      });

      const axis =
        chart.axis_config && typeof chart.axis_config === "object"
          ? (chart.axis_config as Record<string, unknown>)
          : {};
      const categories = Array.isArray(axis.categories) ? axis.categories : [];
      categories.forEach((category, categoryIndex) => {
        if (typeof category === "string" && category.length > 20) {
          errors.push({
            code: "C8_BLOCK_LIMIT_EXCEEDED",
            severity: "error",
            path: `blocks[${index}].chart.axis_config.categories[${categoryIndex}]`,
            message: "category label must be at most 20 characters.",
          });
        }
      });

      const segments = Array.isArray(chart.segments) ? chart.segments : [];
      segments.forEach((rawSegment, segmentIndex) => {
        if (!rawSegment || typeof rawSegment !== "object") return;
        const label = (rawSegment as { label?: unknown }).label;
        if (typeof label === "string" && label.length > 20) {
          errors.push({
            code: "C8_BLOCK_LIMIT_EXCEEDED",
            severity: "error",
            path: `blocks[${index}].chart.segments[${segmentIndex}].label`,
            message: "segment label must be at most 20 characters.",
          });
        }
      });
    }
  });

  // C1: plan and standalone task_card cannot coexist in one message.
  if (hasTopLevelPlan && hasStandaloneTaskCard) {
    errors.push({
      code: "C1_PLAN_TASK_CARD_MIX",
      severity: "error",
      path: "blocks",
      message:
        "a single message cannot contain both a plan block and a standalone task_card.",
    });
  }

  // C7: attachment accent color is incompatible with rich block types.
  if (hasAccent === true) {
    const offenders = blocks
      .map((block) => (typeof block.type === "string" ? block.type : ""))
      .filter((type) => RICH_BLOCK_TYPES.has(type));
    if (offenders.length > 0) {
      errors.push({
        code: "C7_ACCENT_WITH_RICH_BLOCKS",
        severity: "error",
        path: "blocks",
        message: `hasAccent cannot be combined with rich blocks: ${offenders.join(", ")}.`,
      });
    }
  }

  // C8: surface block-count ceilings.
  if (blockCount > hardLimit) {
    errors.push({
      code: "C8_BLOCK_LIMIT_EXCEEDED",
      severity: "error",
      path: "blocks",
      message: `${surface} surface may contain at most ${hardLimit} blocks (got ${blockCount}).`,
    });
  } else if (blockCount > softLimit) {
    const issue: BlockValidationIssue = {
      code: "C8_BLOCK_LIMIT_EXCEEDED",
      severity: enforceSoftLimit ? "error" : "warning",
      path: "blocks",
      message: `${surface} surface holds more than the ${softLimit}-block soft limit (got ${blockCount}).`,
    };
    if (enforceSoftLimit) {
      errors.push(issue);
    } else {
      warnings.push(issue);
    }
  }

  // Configurable visible-copy leak scan.
  if (checkForbiddenTerms) {
    blocks.forEach((block, index) => {
      const strings = collectVisibleStrings(block, `blocks[${index}]`);
      for (const { text, path } of strings) {
        const hits = scanForbiddenSlackCopy(text, forbiddenTerms);
        if (hits.length === 0) continue;
        errors.push({
          code: "FORBIDDEN_TERM_LEAK",
          severity: "error",
          path,
          message: `Leaked forbidden copy: ${hits.join(", ")}.`,
        });
      }
    });
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    blockCount,
    softLimit,
    hardLimit,
  };
}

/**
 * Trim `blocks` to the soft ceiling for `surface` and append a `context` summary
 * block explaining how many blocks were omitted. Never mutates the input array.
 */
export function clampBlocksForSurface(
  blocks: readonly Record<string, unknown>[],
  surface: SlackSurface,
  overflowSummary?: string,
): Record<string, unknown>[] {
  const limit = SURFACE_SOFT_BLOCK_LIMITS[surface];
  if (blocks.length <= limit) return [...blocks];

  const kept = blocks.slice(0, Math.max(0, limit - 1));
  const trimmedCount = blocks.length - kept.length;
  const fallback = `_...${trimmedCount} more blocks were trimmed to fit Slack's ${surface} limit._`;
  const summary =
    typeof overflowSummary === "string" && overflowSummary.trim().length > 0
      ? overflowSummary.trim()
      : fallback;

  const summaryBlock: Record<string, unknown> = {
    type: "context",
    elements: [{ type: "mrkdwn", text: summary }],
  };

  return [...kept, summaryBlock];
}
