import { describe, expect, it, vi } from "vitest";
import {
  installSlackFileReceipts,
  slackFileReceipt,
} from "./slack-file-receipts.js";
import type {
  SlackDirectAdapterLike,
  SlackFilesUploadV2Args,
} from "./types.js";

const TARGET = { channel: "C0123456789", threadTs: "1234567890.123456" };
const FILE = { id: "F0C9V86J6C9" };
const INVALID_LINKS = [
  "http://workspace.slack.com/files/U1/F0C9V86J6C9",
  "https://slack.com.attacker.example/files/U1/F0C9V86J6C9",
  "https://evilslack.com/files/U1/F0C9V86J6C9",
  "https://workspace.slack.com/files/U1/FOTHER",
  "https://workspace.slack.com/files/U1/F0C9V86J6C9extra",
  "https://workspace.slack.com/other/F0C9V86J6C9",
  "https://user:pass@workspace.slack.com/files/U1/F0C9V86J6C9",
  "javascript:alert(1)",
  "",
];

function makeAdapter(
  uploadImpl: (args: SlackFilesUploadV2Args) => Promise<unknown>,
) {
  const adapter: SlackDirectAdapterLike = {
    client: {
      apiCall: vi.fn(async () => ({ ok: true })),
      chat: {
        postMessage: vi.fn(async () => ({ ok: true })),
      },
      filesUploadV2: uploadImpl,
    },
    post: vi.fn(async () => ({ id: "1" })),
    update: vi.fn(async () => ({ ok: true })),
  };
  installSlackFileReceipts(adapter);
  return adapter;
}

describe("Slack file receipts", () => {
  it.each([
    { label: "missing completion ok", files: [{ files: [FILE] }] },
    { label: "rejected completion", files: [{ ok: false, files: [FILE] }] },
    {
      label: "multiple completions",
      files: [
        { ok: true, files: [FILE] },
        { ok: true, files: [FILE] },
      ],
    },
    {
      label: "multiple files",
      files: [{ ok: true, files: [FILE, { id: "FOTHER" }] }],
    },
    ...["", "arbitrary", "C123", "F123 injected", "F"].map((id) => ({
      label: `invalid ID ${id}`,
      files: [{ ok: true, files: [{ id }] }],
    })),
    ...INVALID_LINKS.map((permalink) => ({
      label: `invalid permalink ${permalink}`,
      files: [{ ok: true, files: [{ ...FILE, permalink }] }],
    })),
  ])("leaves $label unconfirmed with one upload", async ({ files }) => {
    const upload = vi.fn(async () => ({ ok: true, files }));
    const adapter = makeAdapter(upload);
    await expect(
      adapter.postFile!(TARGET, {
        bytes: Buffer.from("a,b\r\n"),
        filename: "report.csv",
      }),
    ).resolves.toEqual({ ok: true });
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("returns verified fileId and HTTPS slack.com permalink from one upload", async () => {
    const upload = vi.fn(async () => ({
      ok: true,
      files: [
        {
          ok: true,
          files: [
            {
              id: "F0C9V86J6C9",
              permalink: "https://workspace.slack.com/files/U1/F0C9V86J6C9",
            },
          ],
        },
      ],
    }));
    const adapter = makeAdapter(upload);

    const bytes = Buffer.from("Issue,Owner\r\nOPS-1,Alex\r\n", "utf8");
    const result = await adapter.postFile!(TARGET, {
      bytes,
      filename: "report.csv",
      title: "Report",
      altText: "CSV export",
    });

    expect(upload).toHaveBeenCalledTimes(1);
    expect(upload).toHaveBeenCalledWith({
      channel_id: TARGET.channel,
      thread_ts: TARGET.threadTs,
      file: bytes,
      filename: "report.csv",
      title: "Report",
      alt_text: "CSV export",
    });
    expect(result).toEqual({
      ok: true,
      fileId: "F0C9V86J6C9",
      permalink: "https://workspace.slack.com/files/U1/F0C9V86J6C9",
    });
  });

  it("validates receipts at consumer boundaries and returns failed attempt on rejection", async () => {
    expect(slackFileReceipt({ ok: true, fileId: "arbitrary" })).toBeUndefined();
    for (const permalink of [...INVALID_LINKS, null, 123]) {
      expect(
        slackFileReceipt({ ok: true, fileId: FILE.id, permalink }),
      ).toBeUndefined();
    }
    expect(slackFileReceipt({ ok: true, fileId: FILE.id })).toEqual({
      fileId: FILE.id,
    });

    const upload = vi.fn(async () => {
      throw new Error("files_upload_failed");
    });
    const adapter = makeAdapter(upload);
    await expect(
      adapter.postFile!(TARGET, {
        bytes: Buffer.from("a,b\r\n"),
        filename: "report.csv",
      }),
    ).resolves.toEqual({ ok: false, error: "files_upload_failed" });
  });
});
