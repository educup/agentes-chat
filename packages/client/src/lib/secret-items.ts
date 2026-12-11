import type { TFunction } from "i18next";
import type { SecretRequest, SecretRequestItem } from "../api/types";
import { siteHost } from "./secret-requests";
import { secretOutcome } from "./secret-words";

/**
 * A request for several logins and keys (`request_secret` with `items`), as the web's card and the phone's both walk
 * it: one item a step, each kept in the Vault or skipped as the person answers it.
 */

/** The items the card walks through, as indexes into `items`: what the Vault already shared with the agent stays out. */
export const secretItemSteps = (r: Pick<SecretRequest, "items">) =>
  (r.items ?? []).flatMap((item, i) => (item.state === "shared" ? [] : [i]));

/** The step to show from `from` on: the first one not answered yet (wrapping round), else `from`. */
export function openItemStep(r: Pick<SecretRequest, "items">, from = 0): number {
  const steps = secretItemSteps(r);
  for (let k = 0; k < steps.length; k++) {
    const step = (from + k) % steps.length;
    if (!r.items?.[steps[step] ?? -1]?.state) return step;
  }
  return Math.max(0, Math.min(from, steps.length - 1));
}

/** What people read for one item: the agent's label, else a login's site, else its name in plain words. */
export function secretItemLabel(item: Pick<SecretRequestItem, "label" | "kind" | "site" | "name">): string {
  if (item.label) return item.label;
  if (item.kind === "login" && item.site) return siteHost(item.site);
  const words = item.name.replaceAll("_", " ").toLowerCase();
  return `${words.charAt(0).toUpperCase()}${words.slice(1)}`;
}

/** How a request for several ended, in one line: how many the Vault kept, or how it ended with none. */
export function secretItemsOutcome(
  t: TFunction,
  r: SecretRequest,
  mine: boolean,
  person: string,
  agent: string,
): string {
  const saved = (r.items ?? []).filter((item) => item.state === "saved").length;
  if (saved === 0) return secretOutcome(t, r, mine, person, agent);
  return t("secret.items.kept", { saved, total: secretItemSteps(r).length, agent });
}
