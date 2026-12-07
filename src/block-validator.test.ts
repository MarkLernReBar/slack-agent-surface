import { describe, expect, it } from "vitest";

import {
  MAX_CAROUSEL_CARDS,
  MAX_DATA_TABLE_ROWS,
  MAX_PLAN_MILESTONES,
  SURFACE_HARD_BLOCK_LIMITS,
  SURFACE_SOFT_BLOCK_LIMITS,
  clampBlocksForSurface,
  scanForbiddenSlackCopy,
  validateSlackBlocks,
} from "./block-validator.js";

const section = (text: string): Record<string, unknown> => ({
  type: "section",
  text: { type: "mrkdwn", text },
});

describe("validateSlackBlocks", () => {
  it("accepts a clean message payload", () => {
    const result = validateSlackBlocks(
      [section("Good morning"), section("Pipeline numbers are ready.")],
      { surface: "message" },
    );
    expect(result.ok).toBe(true);
    expect(result.errors).toHaveLength(0);
    expect(result.warnings).toHaveLength(0);
    expect(result.blockCount).toBe(2);
    expect(result.softLimit).toBe(SURFACE_SOFT_BLOCK_LIMITS.message);
    expect(result.hardLimit).toBe(SURFACE_HARD_BLOCK_LIMITS.message);
  });

  it("C1: rejects plan + standalone task_card mix and non-string plan titles", () => {
    const mixed = validateSlackBlocks(
      [
        { type: "plan", title: "Rollout", tasks: [] },
        { type: "task_card", title: "Standalone card" },
      ],
      { surface: "message" },
    );
    expect(mixed.errors.some((e) => e.code === "C1_PLAN_TASK_CARD_MIX")).toBe(
      true,
    );

    const objTitle = validateSlackBlocks(
      [
        {
          type: "plan",
          title: { type: "plain_text", text: "Rollout" },
          tasks: [],
        },
      ],
      { surface: "message" },
    );
    expect(
      objTitle.errors.some((e) => e.code === "C1_PLAN_TITLE_NOT_STRING"),
    ).toBe(true);

    const blankTitle = validateSlackBlocks(
      [{ type: "plan", title: "   ", tasks: [] }],
      { surface: "message" },
    );
    expect(
      blankTitle.errors.some((e) => e.code === "C1_PLAN_TITLE_NOT_STRING"),
    ).toBe(true);
  });

  it("C2: forbids data_table, data_visualization, and markdown inside container", () => {
    const nestedTable = validateSlackBlocks(
      [
        {
          type: "container",
          blocks: [{ type: "data_table", rows: [] }, section("ok")],
        },
      ],
      { surface: "message" },
    );
    expect(
      nestedTable.errors.some((e) => e.code === "C2_CONTAINER_INVALID_CHILD"),
    ).toBe(true);

    const nestedMarkdown = validateSlackBlocks(
      [
        {
          type: "container",
          children: [{ type: "markdown", text: "hello" }],
        },
      ],
      { surface: "message" },
    );
    expect(
      nestedMarkdown.errors.some(
        (e) => e.code === "C2_CONTAINER_INVALID_CHILD",
      ),
    ).toBe(true);

    const cleanContainer = validateSlackBlocks(
      [{ type: "container", blocks: [section("body")] }],
      { surface: "message" },
    );
    expect(cleanContainer.ok).toBe(true);
  });

  it("C3: rejects links and markdown emphasis inside table and data_table cells", () => {
    const result = validateSlackBlocks(
      [
        {
          type: "table",
          rows: [
            [{ type: "raw_text", text: "<https://example.com|docs>" }],
            [{ type: "raw_text", text: "https://example.com" }],
            [{ type: "raw_text", text: "*bold*" }],
            [{ type: "raw_text", text: "plain cell text" }],
          ],
        },
      ],
      { surface: "message" },
    );
    const c3 = result.errors.filter(
      (e) => e.code === "C3_TABLE_CELL_MARKDOWN_OR_LINK",
    );
    expect(c3).toHaveLength(3);
  });

  it("C4: rejects alert blocks on message surface while allowing modal and home", () => {
    const inMessage = validateSlackBlocks([{ type: "alert", text: "Notice" }], {
      surface: "message",
    });
    expect(
      inMessage.errors.some((e) => e.code === "C4_ALERT_FORBIDDEN_IN_MESSAGE"),
    ).toBe(true);

    const inModal = validateSlackBlocks([{ type: "alert", text: "Notice" }], {
      surface: "modal",
    });
    expect(inModal.ok).toBe(true);
  });

  it("C5: requires dispatch_action: true on message-surface input blocks", () => {
    const missing = validateSlackBlocks(
      [
        {
          type: "input",
          label: { type: "plain_text", text: "Notes" },
          element: { type: "plain_text_input" },
        },
      ],
      { surface: "message" },
    );
    expect(
      missing.errors.some(
        (e) => e.code === "C5_MESSAGE_INPUT_MISSING_DISPATCH",
      ),
    ).toBe(true);

    const valid = validateSlackBlocks(
      [
        {
          type: "input",
          dispatch_action: true,
          label: { type: "plain_text", text: "Notes" },
          element: { type: "plain_text_input" },
        },
      ],
      { surface: "message" },
    );
    expect(valid.ok).toBe(true);
  });

  it("C6: enforces six-milestone cap and rejects raw tool names in plan titles", () => {
    const tasks = Array.from({ length: MAX_PLAN_MILESTONES + 1 }, (_, i) => ({
      type: "task_card",
      task_id: `task_${i}`,
      title: `Step ${i}`,
    }));
    const tooMany = validateSlackBlocks(
      [{ type: "plan", title: "Release", tasks }],
      { surface: "message" },
    );
    expect(
      tooMany.errors.some((e) => e.code === "C6_PLAN_TOO_MANY_MILESTONES"),
    ).toBe(true);

    const leakedTool = validateSlackBlocks(
      [
        {
          type: "plan",
          title: "Release",
          tasks: [
            {
              type: "task_card",
              task_id: "task_1",
              title: "Call query_billing_ledger for Q4",
            },
          ],
        },
      ],
      { surface: "message" },
    );
    expect(
      leakedTool.errors.some((e) => e.code === "C6_PLAN_RAW_TOOL_NAME"),
    ).toBe(true);
  });

  it("C7: rejects hasAccent combined with rich blocks", () => {
    const bad = validateSlackBlocks([{ type: "data_table", rows: [] }], {
      surface: "message",
      hasAccent: true,
    });
    expect(
      bad.errors.some((e) => e.code === "C7_ACCENT_WITH_RICH_BLOCKS"),
    ).toBe(true);

    const ok = validateSlackBlocks([section("Plain card")], {
      surface: "message",
      hasAccent: true,
    });
    expect(ok.ok).toBe(true);
  });

  it("C8: enforces hard/soft block caps, carousel cap, data_table row cap, and chart label caps", () => {
    const hard = Array.from(
      { length: SURFACE_HARD_BLOCK_LIMITS.message + 1 },
      () => section("ok"),
    );
    expect(
      validateSlackBlocks(hard, { surface: "message" }).errors.some(
        (e) => e.code === "C8_BLOCK_LIMIT_EXCEEDED",
      ),
    ).toBe(true);

    const soft = Array.from(
      { length: SURFACE_SOFT_BLOCK_LIMITS.message + 1 },
      () => section("ok"),
    );
    const softWarn = validateSlackBlocks(soft, { surface: "message" });
    expect(softWarn.ok).toBe(true);
    expect(softWarn.warnings).toHaveLength(1);

    const softErr = validateSlackBlocks(soft, {
      surface: "message",
      enforceSoftLimit: true,
    });
    expect(softErr.ok).toBe(false);

    const carousel = validateSlackBlocks(
      [
        {
          type: "carousel",
          elements: Array.from({ length: MAX_CAROUSEL_CARDS + 1 }, () => ({
            type: "card",
          })),
        },
      ],
      { surface: "message" },
    );
    expect(
      carousel.errors.some((e) => e.code === "C8_BLOCK_LIMIT_EXCEEDED"),
    ).toBe(true);

    const bigTable = validateSlackBlocks(
      [
        {
          type: "data_table",
          rows: Array.from({ length: MAX_DATA_TABLE_ROWS + 1 }, () => [
            { type: "raw_text", text: "x" },
          ]),
        },
      ],
      { surface: "message" },
    );
    expect(
      bigTable.errors.some((e) => e.code === "C8_BLOCK_LIMIT_EXCEEDED"),
    ).toBe(true);

    const badChart = validateSlackBlocks(
      [
        {
          type: "data_visualization",
          title: "a".repeat(51),
          chart: {
            type: "line",
            series: [{ name: "series-name-over-twenty-chars", data: [] }],
            axis_config: {
              categories: ["category-label-over-twenty-chars"],
            },
            segments: [{ label: "segment-label-over-twenty-chars" }],
          },
        },
      ],
      { surface: "message" },
    );
    expect(
      badChart.errors.filter((e) => e.code === "C8_BLOCK_LIMIT_EXCEEDED"),
    ).toHaveLength(4);
  });

  it("FORBIDDEN_TERM_LEAK: applies default and caller-supplied forbiddenTerms and ignores control keys", () => {
    const defaultLeaks = validateSlackBlocks(
      [
        section("See ARCH-42 before shipping"),
        section("Mismatch on snapshot_rev"),
        {
          type: "section",
          block_id: "ARCH-99_internal_block_id",
          text: { type: "mrkdwn", text: "Clean reader copy" },
        },
      ],
      { surface: "message" },
    );
    expect(
      defaultLeaks.errors.filter((e) => e.code === "FORBIDDEN_TERM_LEAK"),
    ).toHaveLength(2);

    const customLeaks = validateSlackBlocks(
      [
        section("Ask ProjectOrion team for escalation"),
        section("Tier P9 routing active"),
      ],
      {
        surface: "message",
        forbiddenTerms: [
          "ProjectOrion",
          { pattern: /\bP[0-9]\b/, message: "internal priority code (P0-P9)" },
        ],
      },
    );
    expect(
      customLeaks.errors.filter((e) => e.code === "FORBIDDEN_TERM_LEAK"),
    ).toHaveLength(2);

    const skipped = validateSlackBlocks([section("ARCH-42 draft")], {
      surface: "message",
      checkForbiddenTerms: false,
    });
    expect(skipped.ok).toBe(true);
    expect(scanForbiddenSlackCopy("Clean morning update")).toEqual([]);
  });
});

describe("clampBlocksForSurface", () => {
  it("returns a shallow copy under limit and trims with summary block over limit", () => {
    const small = Array.from({ length: 3 }, () => ({ type: "section" }));
    const kept = clampBlocksForSurface(small, "message");
    expect(kept).toHaveLength(3);
    expect(kept).not.toBe(small);

    const large = Array.from({ length: 35 }, () => ({ type: "section" }));
    const clamped = clampBlocksForSurface(
      large,
      "message",
      "_6 additional blocks omitted_",
    );
    expect(clamped).toHaveLength(SURFACE_SOFT_BLOCK_LIMITS.message);
    const tail = clamped[clamped.length - 1]!;
    expect(tail.type).toBe("context");
    const elements = tail.elements as Array<Record<string, unknown>>;
    expect(elements[0]!.text).toBe("_6 additional blocks omitted_");

    const modalClamped = clampBlocksForSurface(
      Array.from({ length: 90 }, () => ({ type: "section" })),
      "modal",
    );
    expect(modalClamped).toHaveLength(SURFACE_SOFT_BLOCK_LIMITS.modal);
  });
});
