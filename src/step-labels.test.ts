import { describe, expect, it } from "vitest";
import {
  DEFAULT_STEPS,
  MAX_FOLLOWUPS,
  createStepLabeler,
  didNotGoThrough,
  stepWording,
} from "./step-labels.js";

const use = (name: string, args: Record<string, unknown> = {}) => ({
  name,
  args,
});

describe("createStepLabeler", () => {
  const labeler = createStepLabeler({
    entities: {
      northwind: "Northwind",
      "cloud-peak": "CloudPeak",
      cloudpeakinc: "CloudPeak",
      acme: "Acme",
    },
    steps: {
      ...DEFAULT_STEPS,
      read_bucket_fill: ["read", "{entity} queue fill"],
    },
    prefixRules: [
      {
        prefix: "ops_desk_",
        changePattern: /^ops_desk_(?:apply|save|retire|undo|cancel)/,
        subject: "the ops desk",
      },
    ],
    followupOffers: [
      { template: "Show {entity}'s queue fill", answeredBy: ["read_bucket_fill"] },
      { template: "Show {entity}'s usage this week", answeredBy: ["read_usage"] },
      { template: "Any sync failures for {entity}?", answeredBy: ["read_sync_issues"] },
      { template: "Is {entity} on target?", answeredBy: ["read_bucket_fill", "read_target"] },
    ],
  });

  it("names registered entities across aliases in doing, done, and failed forms", () => {
    expect(
      labeler.stepWording(use("read_bucket_fill", { tenant: "northwind" })),
    ).toEqual({
      doing: "Reading Northwind's queue fill",
      done: "Read Northwind's queue fill",
      failed: "Could not read Northwind's queue fill",
    });
    expect(
      labeler.stepWording(use("read_sync_issues", { workspace: "Cloud-Peak" }))
        .doing,
    ).toBe("Checking CloudPeak's sync and webhook failures");
  });

  it("never repeats unregistered entity values (anti-injection)", () => {
    const wording = labeler.stepWording(
      use("read_bucket_fill", { tenant: "<@U0ADMIN01> evil'; drop" }),
    );
    expect(wording.doing).toBe("Reading the account's queue fill");
    expect(labeler.entityOf({ tenant: "unknown-org" })).toBeUndefined();
    expect(labeler.entityOf({ tenant: 42 })).toBeUndefined();
  });

  it("separates write steps from read steps in prefix rules and hides unknown tools", () => {
    expect(labeler.stepWording(use("ops_desk_apply_rule")).doing).toBe(
      "Working on the ops desk",
    );
    expect(labeler.stepWording(use("ops_desk_audit")).doing).toBe(
      "Checking the ops desk",
    );
    const fallback = stepWording(use("secret_internal_tool_v2"));
    expect(fallback).toEqual({
      doing: "Working",
      done: "Finished a step",
      failed: "A step did not go through",
    });
    for (const form of Object.values(fallback)) {
      expect(form).not.toContain("_");
    }
  });

  it("offers capped deduplicated followups for a single registered entity only", () => {
    expect(
      labeler.followupsFor([use("read_docs", { account: "northwind" })]),
    ).toHaveLength(MAX_FOLLOWUPS);

    expect(
      labeler.followupsFor([
        use("read_bucket_fill", { tenant: "cloudpeakinc" }),
        use("read_sync_issues", { tenant: "Cloud-Peak" }),
      ]),
    ).toEqual(["Show CloudPeak's usage this week"]);

    expect(
      labeler.followupsFor([
        use("read_bucket_fill", { tenant: "northwind" }),
        use("read_bucket_fill", { tenant: "acme" }),
      ]),
    ).toEqual([]);
    expect(labeler.followupsFor([])).toEqual([]);
  });
});

describe("didNotGoThrough", () => {
  it("detects standard refusal openings and failure JSON statuses", () => {
    expect(didNotGoThrough("ERROR [lookup]: refused")).toBe(true);
    expect(didNotGoThrough("The tool refused these arguments: bad schema")).toBe(
      true,
    );
    expect(
      didNotGoThrough("This looks like a secret or credential. Remove it."),
    ).toBe(true);
    expect(didNotGoThrough(JSON.stringify({ status: "refused" }))).toBe(true);
    expect(didNotGoThrough(JSON.stringify({ status: "stale_revision" }))).toBe(
      true,
    );
    expect(didNotGoThrough(JSON.stringify({ status: "unavailable" }))).toBe(
      true,
    );
    expect(didNotGoThrough(JSON.stringify({ status: "ok", rows: [] }))).toBe(
      false,
    );
    expect(didNotGoThrough(JSON.stringify({ status: "partial" }))).toBe(false);
    expect(didNotGoThrough("Normal reply")).toBe(false);
    expect(didNotGoThrough(undefined)).toBe(false);
  });
});
