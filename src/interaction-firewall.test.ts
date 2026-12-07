import { describe, expect, it, vi } from "vitest";

import {
  DEFAULT_FIREWALL_ACTION_PREFIXES,
  DEFAULT_HITL_ACTION_PREFIXES,
  buildActionPrefixes,
  createInteractionFirewall,
  isFirewallAction,
  isHitlAction,
  parseIntentPayload,
  type FirewallHandlerResult,
  type FirewallIntentPayload,
  type FirewallInteractionEvent,
} from "./interaction-firewall.js";

const okResult: FirewallHandlerResult = { status: "ok" };

function makeEvent(
  overrides: Partial<FirewallInteractionEvent> = {},
): FirewallInteractionEvent {
  return {
    actionId: "agent.approve.confirm",
    actorId: "U0ALICE001",
    value: JSON.stringify({ intent_id: "intent-1", action: "approve" }),
    ...overrides,
  };
}

function createFirewall(
  overrides: Partial<Parameters<typeof createInteractionFirewall>[0]> = {},
) {
  const onAction = vi.fn(
    async (
      _event: FirewallInteractionEvent,
      _payload: FirewallIntentPayload,
      _stored?: Record<string, unknown> | null,
    ): Promise<FirewallHandlerResult> => okResult,
  );
  const onStaleIntent = vi.fn(async () => {});
  const onDebounced = vi.fn(async () => {});
  const firewall = createInteractionFirewall({
    onAction,
    onStaleIntent,
    onDebounced,
    ...overrides,
  });
  return { firewall, onAction, onStaleIntent, onDebounced };
}

describe("DEFAULT_FIREWALL_ACTION_PREFIXES", () => {
  it("enumerates the eight default agent.* prefixes and HITL bypasses", () => {
    expect(DEFAULT_FIREWALL_ACTION_PREFIXES).toEqual([
      "agent.approve.",
      "agent.edit.",
      "agent.open.",
      "agent.undo.",
      "agent.nav.",
      "agent.feedback.",
      "agent.workflow.",
      "agent.home.",
    ]);
    expect(DEFAULT_HITL_ACTION_PREFIXES).toEqual([
      "agent.hitl.",
      "confirm_write",
    ]);
  });

  it("supports custom namespace prefixes", () => {
    expect(buildActionPrefixes("ops")).toContain("ops.approve.");
    expect(buildActionPrefixes("ops.")).toContain("ops.undo.");
  });
});

describe("isFirewallAction and isHitlAction", () => {
  it("matches every default prefix and rejects unknown or empty IDs", () => {
    for (const prefix of DEFAULT_FIREWALL_ACTION_PREFIXES) {
      expect(isFirewallAction(`${prefix}sample`)).toBe(true);
    }
    expect(isFirewallAction("legacy_button_click")).toBe(false);
    expect(isFirewallAction("confirm_write_approve")).toBe(false);
    expect(isFirewallAction("agent.unknown.thing")).toBe(false);
    expect(isFirewallAction("")).toBe(false);
    expect(isFirewallAction(undefined)).toBe(false);
  });

  it("identifies HITL bypass actions", () => {
    expect(isHitlAction("agent.hitl.confirm")).toBe(true);
    expect(isHitlAction("agent.hitl.prompt.open")).toBe(true);
    expect(isHitlAction("confirm_write")).toBe(true);
    expect(isHitlAction("confirm_write_approve")).toBe(true);
    expect(isHitlAction("agent.approve.confirm")).toBe(false);
    expect(isHitlAction("")).toBe(false);
    expect(isHitlAction(undefined)).toBe(false);
  });
});

describe("parseIntentPayload", () => {
  it("parses JSON objects, treats bare strings as intent_id, and ignores malformed input", () => {
    expect(
      parseIntentPayload(
        JSON.stringify({ intent_id: "i-1", action: "approve", extra: 42 }),
      ),
    ).toEqual({ intent_id: "i-1", action: "approve", extra: 42 });
    expect(parseIntentPayload("  intent-abc  ")).toEqual({
      intent_id: "intent-abc",
    });
    expect(parseIntentPayload("{not json")).toEqual({});
    expect(parseIntentPayload("")).toEqual({});
    expect(parseIntentPayload("   ")).toEqual({});
    expect(parseIntentPayload(undefined)).toEqual({});
    expect(parseIntentPayload("[1,2,3]")).toEqual({});
  });
});

describe("HITL isolation and passthrough", () => {
  it("passes HITL actions through untouched and un-debounced", async () => {
    const { firewall, onAction, onDebounced } = createFirewall();
    const first = await firewall.intercept(
      makeEvent({ actionId: "agent.hitl.confirm" }),
    );
    const second = await firewall.intercept(
      makeEvent({ actionId: "agent.hitl.confirm" }),
    );
    const confirmWrite = await firewall.intercept(
      makeEvent({ actionId: "confirm_write_approve" }),
    );

    expect(first).toEqual({ handled: false, outcome: "hitl_passthrough" });
    expect(second).toEqual({ handled: false, outcome: "hitl_passthrough" });
    expect(confirmWrite).toEqual({ handled: false, outcome: "hitl_passthrough" });
    expect(onAction).not.toHaveBeenCalled();
    expect(onDebounced).not.toHaveBeenCalled();
  });

  it("passes legacy non-managed actions through", async () => {
    const { firewall, onAction } = createFirewall();
    const result = await firewall.intercept(
      makeEvent({ actionId: "legacy_panel_refresh" }),
    );
    expect(result).toEqual({ handled: false, outcome: "passthrough" });
    expect(onAction).not.toHaveBeenCalled();
  });

  it("honors a caller-configured custom namespace", async () => {
    const { firewall, onAction } = createFirewall({ namespace: "ops" });
    const hitl = await firewall.intercept(
      makeEvent({ actionId: "ops.hitl.confirm" }),
    );
    expect(hitl).toEqual({ handled: false, outcome: "hitl_passthrough" });

    const dispatched = await firewall.intercept(
      makeEvent({ actionId: "ops.approve.deploy" }),
    );
    expect(dispatched).toEqual({ handled: true, outcome: "dispatched" });
    expect(onAction).toHaveBeenCalledTimes(1);
  });
});

describe("dispatch across all managed prefixes", () => {
  it("dispatches each prefix to onAction with parsed payload", async () => {
    for (const prefix of DEFAULT_FIREWALL_ACTION_PREFIXES) {
      const { firewall, onAction } = createFirewall();
      const actionId = `${prefix}sample`;
      const result = await firewall.intercept(
        makeEvent({
          actionId,
          value: JSON.stringify({ intent_id: `intent-${prefix}`, action: "x" }),
        }),
      );
      expect(result).toEqual({ handled: true, outcome: "dispatched" });
      expect(onAction).toHaveBeenCalledTimes(1);
      const [passedEvent, passedPayload, passedStored] =
        onAction.mock.calls[0]!;
      expect(passedEvent.actionId).toBe(actionId);
      expect(passedPayload).toEqual({
        intent_id: `intent-${prefix}`,
        action: "x",
      });
      expect(passedStored).toBeNull();
    }
  });
});

describe("mobile double-tap debounce", () => {
  it("absorbs duplicate clicks within lockWindowMs and dispatches again after expiry", async () => {
    let tick = 1_000;
    const { firewall, onAction, onDebounced } = createFirewall({
      lockWindowMs: 1000,
      now: () => tick,
    });
    const event = makeEvent({
      actionId: "agent.approve.confirm",
      value: JSON.stringify({ intent_id: "i-1" }),
    });

    expect(await firewall.intercept(event)).toEqual({
      handled: true,
      outcome: "dispatched",
    });

    tick += 400;
    expect(await firewall.intercept(event)).toEqual({
      handled: true,
      outcome: "debounced",
    });
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(onDebounced).toHaveBeenCalledTimes(1);

    tick += 600; // 1000ms total elapsed
    expect(await firewall.intercept(event)).toEqual({
      handled: true,
      outcome: "dispatched",
    });
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it("does not debounce distinct actors on the same intent", async () => {
    let tick = 0;
    const { firewall, onAction } = createFirewall({
      lockWindowMs: 1000,
      now: () => tick,
    });
    const base = makeEvent({
      actionId: "agent.approve.confirm",
      value: JSON.stringify({ intent_id: "i-3" }),
    });

    await firewall.intercept({ ...base, actorId: "U0ALICE001" });
    tick += 100;
    const second = await firewall.intercept({ ...base, actorId: "U0BOB00002" });
    expect(second).toEqual({ handled: true, outcome: "dispatched" });
    expect(onAction).toHaveBeenCalledTimes(2);
  });

  it("allows immediate redispatch after clearLocks()", async () => {
    let tick = 0;
    const { firewall, onAction } = createFirewall({
      lockWindowMs: 1000,
      now: () => tick,
    });
    const event = makeEvent({ value: JSON.stringify({ intent_id: "i-4" }) });

    await firewall.intercept(event);
    tick += 100;
    firewall.clearLocks();
    expect(await firewall.intercept(event)).toEqual({
      handled: true,
      outcome: "dispatched",
    });
    expect(onAction).toHaveBeenCalledTimes(2);
  });
});

describe("stale intent recovery", () => {
  it.each(["agent.approve.", "agent.edit.", "agent.undo."])(
    "recovers stale stateful intent for %s without throwing",
    async (prefix) => {
      const { firewall, onAction, onStaleIntent } = createFirewall({
        resolveIntent: () => null,
      });
      const result = await firewall.intercept(
        makeEvent({
          actionId: `${prefix}target`,
          value: JSON.stringify({ intent_id: "expired-before-deploy" }),
        }),
      );
      expect(result.handled).toBe(true);
      expect(result.outcome).toBe("stale_intent");
      expect(result.message).toContain("expired");
      expect(onAction).not.toHaveBeenCalled();
      expect(onStaleIntent).toHaveBeenCalledTimes(1);
    },
  );

  it("treats throwing resolveIntent as stale_intent", async () => {
    const { firewall, onAction, onStaleIntent } = createFirewall({
      resolveIntent: () => {
        throw new Error("store unavailable");
      },
    });
    const result = await firewall.intercept(
      makeEvent({
        actionId: "agent.undo.target",
        value: JSON.stringify({ intent_id: "gone" }),
      }),
    );
    expect(result.outcome).toBe("stale_intent");
    expect(onAction).not.toHaveBeenCalled();
    expect(onStaleIntent).toHaveBeenCalledTimes(1);
  });

  it.each(["agent.nav.", "agent.home."])(
    "allows stateless navigation %s even when resolveIntent returns null",
    async (prefix) => {
      const { firewall, onAction, onStaleIntent } = createFirewall({
        resolveIntent: () => null,
      });
      const result = await firewall.intercept(
        makeEvent({
          actionId: `${prefix}view`,
          value: JSON.stringify({ intent_id: "gone" }),
        }),
      );
      expect(result).toEqual({ handled: true, outcome: "dispatched" });
      expect(onAction).toHaveBeenCalledTimes(1);
      expect(onStaleIntent).not.toHaveBeenCalled();
    },
  );
});

describe("handler outcome mapping", () => {
  it("maps unauthorized, error, stale_intent, and thrown errors cleanly", async () => {
    const { firewall: unauth } = createFirewall({
      onAction: async () => ({ status: "unauthorized", message: "forbidden" }),
    });
    expect(await unauth.intercept(makeEvent())).toEqual({
      handled: true,
      outcome: "unauthorized",
      message: "forbidden",
    });

    const { firewall: handlerErr } = createFirewall({
      onAction: async () => ({ status: "error", message: "failed" }),
    });
    expect(await handlerErr.intercept(makeEvent())).toEqual({
      handled: true,
      outcome: "error",
      message: "failed",
    });

    const { firewall: thrown } = createFirewall({
      onAction: async () => {
        throw new Error("boom");
      },
    });
    expect(await thrown.intercept(makeEvent())).toEqual({
      handled: true,
      outcome: "error",
      message: "boom",
    });
  });
});
