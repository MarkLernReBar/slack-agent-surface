import type { ContextEntry, ProviderActor } from "./types.js";

/**
 * Build per-turn requester attribution context (`name <email> (platform id ...)`).
 * Returns `[]` when no actor ID was resolved by the platform adapter.
 */
export function senderContext(
  actor: ProviderActor | undefined,
  platform: string,
): ContextEntry[] {
  if (!actor?.id) return [];
  const label = `${actor.name ?? actor.id}${actor.email ? ` <${actor.email}>` : ""} (${platform} id ${actor.id})`;
  return [{ description: `Requesting ${platform} user`, value: label }];
}
