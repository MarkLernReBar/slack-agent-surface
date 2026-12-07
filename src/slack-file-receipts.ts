/**
 * Strict validation and wire-boundary preservation of Slack `filesUploadV2` receipts.
 *
 * Ensures one atomic upload returning either a verified Slack file ID (`F...`) with
 * an HTTPS `*.slack.com/files/<USER>/<FILE_ID>` permalink, an honest ambiguous
 * `{ ok: true }` when Slack did not confirm a single file, or `{ ok: false, error }`.
 */

import type {
  SlackDirectAdapterLike,
  SlackFileUploadInput,
  SlackFileUploadOutcome,
  SlackMessageTarget,
} from "./types.js";

export interface SlackFileReceipt {
  fileId: string;
  permalink?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Validate a receipt object at any consumer boundary. Returns undefined if malformed or spoofed. */
export function slackFileReceipt(value: unknown): SlackFileReceipt | undefined {
  const result = asRecord(value);
  if (
    !result ||
    result.ok !== true ||
    typeof result.fileId !== "string" ||
    !/^F[A-Z0-9]+$/.test(result.fileId)
  ) {
    return undefined;
  }
  const { fileId, permalink } = result;
  if (permalink === undefined) return { fileId };
  if (typeof permalink !== "string" || /[\s<>|\\]/.test(permalink)) {
    return undefined;
  }
  try {
    const url = new URL(permalink);
    const path = /^\/files\/[A-Z0-9]+\/(F[A-Z0-9]+)(?:\/[^/]*)?$/.exec(
      url.pathname,
    );
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      url.port ||
      !(url.hostname === "slack.com" || url.hostname.endsWith(".slack.com")) ||
      path?.[1] !== fileId
    ) {
      return undefined;
    }
  } catch {
    return undefined;
  }
  return { fileId, permalink };
}

function completedSlackFileReceipt(
  value: unknown,
): SlackFileReceipt | undefined {
  const result = asRecord(value);
  if (
    !result ||
    result.ok !== true ||
    !Array.isArray(result.files) ||
    result.files.length !== 1
  ) {
    return undefined;
  }
  const completed = asRecord(result.files[0]);
  if (
    !completed ||
    completed.ok !== true ||
    !Array.isArray(completed.files) ||
    completed.files.length !== 1
  ) {
    return undefined;
  }
  const file = asRecord(completed.files[0]);
  return slackFileReceipt({
    ok: true,
    fileId: file?.id,
    permalink: file?.permalink,
  });
}

/**
 * Install receipt-preserving `postFile` on a Slack adapter using `client.filesUploadV2`.
 */
export function installSlackFileReceipts(
  adapter: SlackDirectAdapterLike,
): void {
  const uploadV2 = adapter.client?.filesUploadV2;
  if (typeof uploadV2 !== "function") {
    throw new Error(
      "installSlackFileReceipts: Slack WebClient filesUploadV2 unavailable",
    );
  }

  adapter.postFile = async (
    target: SlackMessageTarget,
    { bytes, filename, title, altText }: SlackFileUploadInput,
  ): Promise<SlackFileUploadOutcome> => {
    const channel = target?.channel;
    const threadTs = target?.threadTs;
    if (typeof channel !== "string" || channel.length === 0) {
      return { ok: false, error: "Slack file upload target has no channel" };
    }
    try {
      const baseArgs = {
        channel_id: channel,
        file: Buffer.from(bytes),
        filename,
        ...(title !== undefined ? { title } : {}),
        ...(altText !== undefined ? { alt_text: altText } : {}),
      };
      const result = await uploadV2.call(
        adapter.client,
        typeof threadTs === "string" && threadTs.length > 0
          ? { ...baseArgs, thread_ts: threadTs }
          : baseArgs,
      );
      const receipt = completedSlackFileReceipt(result);
      return receipt ? { ok: true, ...receipt } : { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };
}
