import { describe, expect, test } from "bun:test";
import type { SecretRequest, SecretRequestItem } from "@agenteschat/client";
import {
  openItemStep,
  secretItemLabel,
  secretItemSteps,
  secretItemsOutcome,
} from "@agenteschat/client/lib/secret-items";
import type { TFunction } from "i18next";

const item = (over: Partial<SecretRequestItem> & Pick<SecretRequestItem, "name" | "kind">): SecretRequestItem => ({
  label: null,
  site: null,
  username: null,
  purpose: "For the API",
  help: null,
  state: null,
  ...over,
});
const request = (items: SecretRequestItem[], status: SecretRequest["status"] = "pending") =>
  ({ status, items }) as SecretRequest;
/** The key and its values, so a test reads what the card would say. */
const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}${values ? JSON.stringify(values) : ""}`) as TFunction;

describe("a request for several logins and keys, as the phone's card walks it", () => {
  const items = [
    item({ name: "ACME_LOGIN", kind: "login", site: "https://acme.example", state: "shared" }),
    item({ name: "HOSTCO_LOGIN", kind: "login", site: "https://hostco.example" }),
    item({ name: "CLOUDY_APP_KEY", kind: "key", label: "Cloudy application key" }),
    item({ name: "CLOUDY_APP_SECRET", kind: "key" }),
  ];

  test("what the Vault already shared is no step; the card opens on the first one not answered", () => {
    expect(secretItemSteps(request(items))).toEqual([1, 2, 3]);
    expect(openItemStep(request(items))).toBe(0);
    const firstSaved = items.map((i, n) => (n === 1 ? { ...i, state: "saved" as const } : i));
    expect(openItemStep(request(firstSaved))).toBe(1);
    // After the last one, it wraps to one skipped over earlier.
    const middleOpen = items.map((i, n) => (n === 1 || n === 3 ? { ...i, state: "skipped" as const } : i));
    expect(openItemStep(request(middleOpen), 2)).toBe(1);
  });

  test("each item reads as the agent's label, a login's site, or its name in plain words", () => {
    expect(items.slice(1).map(secretItemLabel)).toEqual([
      "hostco.example",
      "Cloudy application key",
      "Cloudy app secret",
    ]);
  });

  test("closed, the card says how many the Vault kept, or how it ended with none", () => {
    const answered = items.map((i, n) => ({ ...i, state: i.state ?? (n === 2 ? "skipped" : "saved") }));
    expect(secretItemsOutcome(t, request(answered, "delivered"), true, "Walter", "Ada")).toBe(
      'secret.items.kept{"saved":2,"total":3,"agent":"Ada"}',
    );
    expect(secretItemsOutcome(t, request(items, "declined"), true, "Walter", "Ada")).toBe(
      'secret.endedDeclined{"agent":"Ada"}',
    );
  });
});
