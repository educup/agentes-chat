import { expect, test } from "bun:test";
import { evaluateRules, validArguments } from "../src/agent-hub/core";
import { type Manifest, parseManifest } from "../src/agent-hub/manifest";

test("explicit deny wins over approval and allow, absent grants abstain", () => {
  const context = { dm: false, isCase: true, channelId: "forum" };
  const rule = { context: "case", channelId: "forum" } as const;
  const rules = [
    { ...rule, roleId: "reader", decision: "allow" as const },
    { ...rule, roleId: "reviewer", decision: "approve" as const },
    { ...rule, roleId: "blocked", decision: "deny" as const },
  ];
  expect(evaluateRules(rules, ["admin"], context).decision).toBe("deny");
  expect(evaluateRules(rules, ["reader", "admin"], context).decision).toBe("allow");
  expect(evaluateRules(rules, ["reader", "reviewer"], context).decision).toBe("approve");
  expect(evaluateRules(rules, ["reader", "reviewer", "blocked"], context).decision).toBe("deny");
  expect(evaluateRules(rules, ["reader"], { ...context, isCase: false }).decision).toBe("deny");
  expect(evaluateRules(rules, ["reader"], { ...context, channelId: "other" }).decision).toBe("deny");
});
test("local definitions and exact object constraints are enforced", () => {
  const inputSchema = {
    type: "object",
    $defs: { code: { type: "string", pattern: "^[a-z]{2}$" } },
    properties: { tag: { $ref: "#/$defs/code" } },
    required: ["tag"],
    additionalProperties: false,
  };
  expect(validArguments(inputSchema, { tag: "ab" })).toBe(true);
  expect(validArguments(inputSchema, { tag: "abc" })).toBe(false);
  expect(validArguments(inputSchema, { tag: "ab", extra: "field" })).toBe(false);
  expect(validArguments({ ...inputSchema, $defs: { code: { $ref: "#/$defs/code" } } }, { tag: "ab" })).toBe(false);
  const tool: Manifest["tools"][number] = {
    name: "read",
    title: "Read",
    description: "Read a tag",
    effect: "read",
    inputSchema,
  };
  const manifest: Manifest = {
    version: "1",
    revision: 1,
    authorization: "chat-v1",
    display_name: "Tags",
    delivery: { mode: "poll", events: ["agent.wake"] },
    tools: [tool],
  };
  expect(parseManifest(manifest)).toEqual(manifest);
  expect(() =>
    parseManifest({ ...manifest, tools: [{ ...tool, inputSchema: { type: "object", required: 42 } }] }),
  ).toThrow();
  expect(() =>
    parseManifest({ ...manifest, tools: Array.from({ length: 501 }, (_, i) => ({ ...tool, name: `read_${i}` })) }),
  ).toThrow();
});
