/**
 * Preserve complete, untruncated top-level Slack `text` at the wire boundary for
 * screen readers and clear stale attachments on full block replacements.
 *
 * Slack Block Kit blocks are not read verbatim by screen readers; assistive tech
 * relies on the top-level `text` field. Many adapters truncate that field to 150
 * characters for notification previews, dropping table rows and metric tails.
 *
 * Using `AsyncLocalStorage`, `installSlackAccessibility` captures each call's
 * explicit root `fallbackText` (failing loud above Slack's 40,000-character hard
 * ceiling) and substitutes it at `client.chat.postMessage` / `client.chat.update`
 * without mixing concurrent calls or affecting direct client writes.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type {
  MessageNode,
  RenderedSlackMessage,
  SlackDirectAdapterLike,
} from "./types.js";

/** Hard Slack ceiling for top-level message `text`. Exceeding it fails loud instead of silently cutting text. */
export const SLACK_MESSAGE_TEXT_CEILING = 40_000;

interface FallbackContext {
  fallback: string | null;
  replaceAttachments: boolean;
}

const fallbackContext = new AsyncLocalStorage<FallbackContext>();

function isMessageWithFallbackText(node: MessageNode): boolean {
  return (
    node.type === "message" && typeof node.props?.fallbackText === "string"
  );
}

/**
 * Extract the explicit root message `fallbackText` verbatim, without 150-char truncation.
 * Returns `null` when absent or blank, and throws above `SLACK_MESSAGE_TEXT_CEILING`.
 */
export function explicitRootFallbackText(
  ir: readonly MessageNode[],
): string | null {
  const node = ir.find(isMessageWithFallbackText);
  if (!node) return null;
  const fallback = node.props?.fallbackText;
  if (typeof fallback !== "string" || fallback.trim().length === 0) return null;
  if (fallback.length > SLACK_MESSAGE_TEXT_CEILING) {
    throw new Error(
      `Slack top-level message text is ${fallback.length} characters; the ` +
        `ceiling is ${SLACK_MESSAGE_TEXT_CEILING}. Bound the card's ` +
        "screen-reader text instead of letting Slack silently cut it.",
    );
  }
  return fallback;
}

export interface InstallSlackAccessibilityOptions {
  /**
   * Optional renderer hook used during `update()` to inspect whether the replacement
   * message has non-accent top-level blocks (which require `attachments: []` to clear
   * previously stored accented attachments). When omitted, inspects root node `props.accent`
   * and whether `ir` is non-empty.
   */
  renderMessage?: (ir: readonly MessageNode[]) => RenderedSlackMessage;
}

function defaultInspectLayout(ir: readonly MessageNode[]): {
  hasBlocks: boolean;
  hasAccent: boolean;
} {
  if (ir.length === 0) return { hasBlocks: false, hasAccent: false };
  const root = ir.find((node) => node.type === "message");
  const accent = root?.props?.accent;
  const hasAccent = typeof accent === "string" && accent.trim().length > 0;
  return { hasBlocks: true, hasAccent };
}

/**
 * Wrap an adapter's `post`/`update` and its `client.chat.postMessage`/`chat.update`
 * so explicit screen-reader fallback text survives verbatim and stale attachments clear
 * on non-accent block updates.
 *
 * Call this before `installTaskTitleHumanizer` when using both on the same client.
 */
export function installSlackAccessibility(
  adapter: SlackDirectAdapterLike,
  options: InstallSlackAccessibilityOptions = {},
): void {
  const client = adapter.client;
  const rawPostMessage = client?.chat?.postMessage;
  const rawUpdateMessage = client?.chat?.update;
  if (
    !client?.chat ||
    typeof rawPostMessage !== "function" ||
    typeof rawUpdateMessage !== "function"
  ) {
    throw new Error(
      "installSlackAccessibility: Slack WebClient chat.postMessage/update unavailable",
    );
  }

  const originalPost = adapter.post.bind(adapter);
  adapter.post = async (target, ir) => {
    const fallback = explicitRootFallbackText(ir);
    return fallbackContext.run(
      { fallback, replaceAttachments: false },
      () => originalPost(target, ir),
    );
  };

  const originalUpdate = adapter.update.bind(adapter);
  adapter.update = async (ref, ir) => {
    const fallback = explicitRootFallbackText(ir);
    let replaceAttachments: boolean;
    if (options.renderMessage) {
      const { blocks, accent } = options.renderMessage(ir);
      replaceAttachments = !accent && blocks.length > 0;
    } else {
      const { hasBlocks, hasAccent } = defaultInspectLayout(ir);
      replaceAttachments = !hasAccent && hasBlocks;
    }
    return fallbackContext.run(
      { fallback, replaceAttachments },
      () => originalUpdate(ref, ir),
    );
  };

  const chat = client.chat;
  const originalPostMessage = rawPostMessage.bind(chat);
  chat.postMessage = async (args) => {
    const fallback = fallbackContext.getStore()?.fallback;
    if (fallback != null && args && "text" in args) {
      return originalPostMessage({ ...args, text: fallback });
    }
    return originalPostMessage(args);
  };

  const originalUpdateMessage = rawUpdateMessage.bind(chat);
  chat.update = async (args) => {
    const context = fallbackContext.getStore();
    if (!context) return originalUpdateMessage(args);
    const { fallback, replaceAttachments } = context;
    return originalUpdateMessage({
      ...args,
      ...(fallback != null && "text" in args ? { text: fallback } : {}),
      ...(replaceAttachments ? { attachments: [] } : {}),
    });
  };
}
