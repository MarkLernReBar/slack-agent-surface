/**
 * Offline demonstration of all 8 Block Kit constraint checks, configurable copy-leak
 * scanning, surface clamping, double-tap interaction firewalling, and stale deploy recovery.
 *
 * Run from the repository root:
 *   pnpm demo
 */

import {
  clampBlocksForSurface,
  createInteractionFirewall,
  validateSlackBlocks,
} from "../src/index.js";

async function main(): Promise<void> {
  console.log("1. EIGHT SILENT BLOCK KIT HTTP 400 TRAPS + CONFIGURABLE LEAK SCANNER");

  const brokenPayload: Record<string, unknown>[] = [
    // C1: plan.title as text object + C6: >6 milestones + C6: raw tool name
    {
      type: "plan",
      title: { type: "plain_text", text: "Deploy checklist" },
      tasks: [
        { type: "task_card", task_id: "t1", title: "Call read_billing_ledger" },
        { type: "task_card", task_id: "t2", title: "Verify metrics" },
        { type: "task_card", task_id: "t3", title: "Check queues" },
        { type: "task_card", task_id: "t4", title: "Review diffs" },
        { type: "task_card", task_id: "t5", title: "Notify owners" },
        { type: "task_card", task_id: "t6", title: "Publish notes" },
        { type: "task_card", task_id: "t7", title: "Archive run" },
      ],
    },
    // C1: standalone task_card mixed with plan
    { type: "task_card", title: "Standalone task" },
    // C2: data_table nested inside container
    { type: "container", blocks: [{ type: "data_table", rows: [] }] },
    // C3: markdown emphasis and link inside table cell
    {
      type: "table",
      rows: [[{ type: "raw_text", text: "*bold* <https://acme.example|link>" }]],
    },
    // C4: alert block on message surface
    { type: "alert", text: "Modal-only alert" },
    // C5: message-surface input missing dispatch_action: true
    {
      type: "input",
      label: { type: "plain_text", text: "Reason" },
      element: { type: "plain_text_input" },
    },
    // C8: data_visualization title > 50 chars + series name > 20 chars
    {
      type: "data_visualization",
      title: "Quarterly Pipeline Throughput Across All Enterprise Regions",
      chart: {
        type: "line",
        series: [{ name: "enterprise-west-series-alpha", data: [1, 2, 3] }],
      },
    },
    // Configurable leak scan: internal codename + ticket ref
    {
      type: "section",
      text: {
        type: "mrkdwn",
        text: "Escalated via ProjectOrion (ARCH-404) on snapshot_rev 9.",
      },
    },
  ];

  const report = validateSlackBlocks(brokenPayload, {
    surface: "message",
    hasAccent: true, // C7: accent combined with rich blocks (plan, container, data_visualization)
    forbiddenTerms: [
      "ProjectOrion",
      { pattern: /\bARCH-\d+\b/, message: "architecture ticket (ARCH-N)" },
      { pattern: /\bsnapshot_rev\b/, message: "internal field snapshot_rev" },
    ],
  });

  const uniqueCodes = [...new Set(report.errors.map((err) => err.code))].sort();
  console.log(`   ok:            ${report.ok}`);
  console.log(`   error count:   ${report.errors.length}`);
  console.log(`   caught codes:  ${uniqueCodes.join(", ")}`);
  if (report.ok || uniqueCodes.length < 9) {
    throw new Error("Expected all 8 Block Kit constraints + leak scanner to fire");
  }

  console.log("\n2. SURFACE CLAMPING (38 blocks -> 30-block message soft limit)");
  const oversized = Array.from({ length: 38 }, (_, i) => ({
    type: "section",
    text: { type: "mrkdwn", text: `Row ${i + 1}` },
  }));
  const clamped = clampBlocksForSurface(oversized, "message");
  const clampedCheck = validateSlackBlocks(clamped, { surface: "message" });
  console.log(`   input blocks:  ${oversized.length}`);
  console.log(`   output blocks: ${clamped.length} (valid=${clampedCheck.ok})`);
  if (!clampedCheck.ok || clamped.length !== 30) {
    throw new Error("Expected clamped payload to satisfy message soft limit");
  }

  console.log("\n3. PRE-SINK INTERACTION FIREWALL (mobile double-tap, HITL isolation, stale deploy)");
  let nowMs = 10_000;
  let executions = 0;
  const liveIntents = new Map<string, Record<string, unknown>>([
    ["intent-live-1", { target: "deploy-42" }],
  ]);

  const firewall = createInteractionFirewall({
    namespace: "agent",
    lockWindowMs: 1000,
    now: () => nowMs,
    resolveIntent: (id) => liveIntents.get(id) ?? null,
    onAction: async () => {
      executions += 1;
      return { status: "ok", message: "Applied once." };
    },
  });

  const firstClick = await firewall.intercept({
    actionId: "agent.approve.deploy",
    actorId: "U0ALICE001",
    value: JSON.stringify({ intent_id: "intent-live-1" }),
  });
  nowMs += 250; // Mobile double-tap 250ms later
  const doubleTap = await firewall.intercept({
    actionId: "agent.approve.deploy",
    actorId: "U0ALICE001",
    value: JSON.stringify({ intent_id: "intent-live-1" }),
  });
  const hitlBypass = await firewall.intercept({
    actionId: "agent.hitl.confirm",
    actorId: "U0ALICE001",
    value: JSON.stringify({ intent_id: "intent-live-1" }),
  });
  const staleAfterDeploy = await firewall.intercept({
    actionId: "agent.approve.deploy",
    actorId: "U0ALICE001",
    value: JSON.stringify({ intent_id: "intent-from-previous-deploy" }),
  });

  console.log(`   first click:        ${firstClick.outcome} (executions=${executions})`);
  console.log(`   250ms double-tap:   ${doubleTap.outcome} (executions=${executions})`);
  console.log(`   HITL action:        ${hitlBypass.outcome} (handled=${hitlBypass.handled})`);
  console.log(`   stale deploy card:  ${staleAfterDeploy.outcome} ("${staleAfterDeploy.message}")`);

  if (
    firstClick.outcome !== "dispatched" ||
    doubleTap.outcome !== "debounced" ||
    executions !== 1 ||
    hitlBypass.outcome !== "hitl_passthrough" ||
    staleAfterDeploy.outcome !== "stale_intent"
  ) {
    throw new Error("Interaction firewall assertions failed");
  }

  console.log("\ndemo complete: 8 Block Kit traps, leak scan, clamping, debounce, and stale recovery verified offline");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
