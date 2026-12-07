import { describe, expect, it } from "vitest";
import { senderContext } from "./sender-context.js";

describe("senderContext", () => {
  it("returns [] when there is no actor", () => {
    expect(senderContext(undefined, "slack")).toEqual([]);
  });

  it("formats a Slack actor with email", () => {
    expect(
      senderContext(
        { id: "U0ALICE001", kind: "human", name: "Ada", email: "ada@acme.example" },
        "slack",
      ),
    ).toEqual([
      {
        description: "Requesting slack user",
        value: "Ada <ada@acme.example> (slack id U0ALICE001)",
      },
    ]);
  });

  it("formats actors without email or display name", () => {
    expect(
      senderContext({ id: "teams-user-1", kind: "human", name: "Bob" }, "teams"),
    ).toEqual([
      {
        description: "Requesting teams user",
        value: "Bob (teams id teams-user-1)",
      },
    ]);
    expect(
      senderContext({ id: "teams-user-1", kind: "human" }, "teams"),
    ).toEqual([
      {
        description: "Requesting teams user",
        value: "teams-user-1 (teams id teams-user-1)",
      },
    ]);
  });
});
