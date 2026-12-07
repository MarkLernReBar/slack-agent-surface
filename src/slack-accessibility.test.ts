import { describe, expect, it, vi } from "vitest";
import {
  SLACK_MESSAGE_TEXT_CEILING,
  explicitRootFallbackText,
  installSlackAccessibility,
} from "./slack-accessibility.js";
import type {
  MessageNode,
  SlackDirectAdapterLike,
  SlackPostMessageArgs,
  SlackUpdateArgs,
} from "./types.js";

function truncateSummary(ir: readonly MessageNode[]): string {
  const root = ir.find((node) => node.type === "message");
  const raw =
    typeof root?.props?.fallbackText === "string"
      ? root.props.fallbackText
      : "Default summary";
  return raw.length > 150 ? `${raw.slice(0, 147)}...` : raw;
}

function fakeAdapter() {
  const postMessage = vi.fn(async (_args: SlackPostMessageArgs) => ({
    ok: true,
    ts: "111.222",
  }));
  const updateMessage = vi.fn(async (_args: SlackUpdateArgs) => ({ ok: true }));

  const adapter: SlackDirectAdapterLike = {
    client: {
      apiCall: vi.fn(async () => ({ ok: true })),
      chat: {
        postMessage,
        update: updateMessage,
      },
    },
    async post(target, ir) {
      const root = ir.find((n) => n.type === "message");
      const accent =
        typeof root?.props?.accent === "string" ? root.props.accent : undefined;
      const blocks = [{ type: "section", text: { type: "mrkdwn", text: "body" } }];
      await adapter.client.chat.postMessage({
        channel: target.channel,
        ...(target.threadTs ? { thread_ts: target.threadTs } : {}),
        text: truncateSummary(ir),
        ...(accent
          ? { attachments: [{ color: accent, blocks }] }
          : { blocks }),
        unfurl_links: false,
      });
      return { id: "111.222", channel: target.channel, ts: "111.222" };
    },
    async update(ref, ir) {
      const root = ir.find((n) => n.type === "message");
      const accent =
        typeof root?.props?.accent === "string" ? root.props.accent : undefined;
      const blocks =
        ir.length > 0
          ? [{ type: "section", text: { type: "mrkdwn", text: "updated" } }]
          : [];
      await adapter.client.chat.update!({
        channel: ref.channel ?? "C0123456789",
        ts: ref.id,
        text: truncateSummary(ir),
        ...(accent
          ? { attachments: [{ color: accent, blocks }] }
          : blocks.length > 0
            ? { blocks }
            : {}),
      });
    },
  };

  installSlackAccessibility(adapter);
  return { adapter, postMessage, updateMessage };
}

function messageIR(fallbackText?: string, accent?: string): MessageNode[] {
  return [
    {
      type: "message",
      props: {
        ...(fallbackText !== undefined ? { fallbackText } : {}),
        ...(accent !== undefined ? { accent } : {}),
      },
    },
  ];
}

function longFallback(tag: string): string {
  return `acme report: ${"x".repeat(400)} FINAL-${tag}-VALUE-9931`;
}

const TARGET = { channel: "C0123456789", threadTs: "1234567890.123456" };

describe("installSlackAccessibility", () => {
  it("preserves full explicit fallback text past the 150-char notification cut", async () => {
    const { adapter, postMessage } = fakeAdapter();
    const fallback = longFallback("ALPHA");
    const ir = messageIR(fallback);

    expect(truncateSummary(ir).length).toBeLessThanOrEqual(150);
    await adapter.post(TARGET, ir);

    expect(postMessage).toHaveBeenCalledTimes(1);
    const sent = postMessage.mock.calls[0]![0];
    expect(sent.text).toBe(fallback);
    expect(sent.text).toContain("FINAL-ALPHA-VALUE-9931");
  });

  it("clears stale attachments on non-accent block updates and preserves accented updates", async () => {
    const { adapter, updateMessage } = fakeAdapter();

    const plainFallback = longFallback("PLAIN");
    await adapter.update({ id: "111.222", channel: TARGET.channel }, messageIR(plainFallback));
    expect(updateMessage.mock.calls[0]![0]).toMatchObject({
      text: plainFallback,
      attachments: [],
    });

    const accentFallback = longFallback("ACCENT");
    await adapter.update(
      { id: "111.222", channel: TARGET.channel },
      messageIR(accentFallback, "#27AE60"),
    );
    expect(updateMessage.mock.calls[1]![0].attachments).toEqual([
      expect.objectContaining({ color: "#27AE60" }),
    ]);

    // Empty IR does not inject attachments: [].
    await adapter.update({ id: "111.222", channel: TARGET.channel }, []);
    expect(updateMessage.mock.calls[2]![0]).not.toHaveProperty("attachments");
  });

  it("isolates concurrent posts and leaves direct raw client writes untouched", async () => {
    const { adapter, postMessage, updateMessage } = fakeAdapter();
    const alpha = longFallback("C-ALPHA");
    const beta = longFallback("C-BETA");

    await Promise.all([
      adapter.post({ channel: "C1", threadTs: "1.1" }, messageIR(alpha)),
      adapter.post({ channel: "C2", threadTs: "2.2" }, messageIR(beta)),
    ]);

    const texts = postMessage.mock.calls.map(([args]) => args.text);
    expect(texts).toContain(alpha);
    expect(texts).toContain(beta);

    const rawArgs: SlackUpdateArgs = { channel: "C1", ts: "1.1", text: "raw" };
    await adapter.client.chat.update!(rawArgs);
    expect(updateMessage).toHaveBeenCalledWith(rawArgs);
  });

  it("fails loud above Slack's 40,000-character top-level text ceiling", async () => {
    const { adapter, postMessage } = fakeAdapter();
    const oversized = "y".repeat(SLACK_MESSAGE_TEXT_CEILING + 1);
    await expect(
      adapter.post(TARGET, messageIR(oversized)),
    ).rejects.toThrow(/ceiling is 40000/);
    expect(postMessage).not.toHaveBeenCalled();
  });

  it("returns null for fallback-less IR in explicitRootFallbackText", () => {
    expect(explicitRootFallbackText([])).toBeNull();
    expect(explicitRootFallbackText(messageIR(undefined))).toBeNull();
    expect(explicitRootFallbackText(messageIR("   "))).toBeNull();
  });
});
