import { afterEach, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { HubDetail, HubRule, HubTool } from "@agenteschat/client";
import { cleanup, fireEvent, render, within } from "@testing-library/react";
import { I18nextProvider } from "react-i18next";
import { Catalog } from "@/components/agent-hub/Catalog";
import { assign, changes, defaultScope, filterTools, groupTools, withActive } from "@/components/agent-hub/policy";
import { createI18n } from "@/i18n";

afterEach(cleanup);

const tool = (i: number): HubTool => ({
  bindingId: String(i),
  name: `service.read_${i}`,
  title: `Read item ${i}`,
  effect: "read",
  active: true,
  source: "agent",
  revision: 1,
  syncedAt: "2026-01-01",
  description: "Customer record",
  inputSchema: {},
});

const rule: HubRule = { bindingId: "0", roleId: "reader", decision: "allow", context: "case", channelId: "support" };
const base: HubDetail = {
  enabled: true,
  revision: 1,
  policyVersion: 1,
  delivery: "poll",
  proposedUrl: null,
  roles: [{ id: "reader", name: "Reader" }],
  tools: Array.from({ length: 120 }, (_, i) => tool(i)),
  rules: [rule, { ...rule, channelId: null }, { ...rule, roleId: "reviewer" }],
  activity: [],
};
const active = new Set(base.tools.map((x) => x.bindingId));
const scope = defaultScope(base.rules, "reader");

test("editing a linked case keeps rules in other channels and roles, including general case access", () => {
  expect(scope).toEqual({ roleId: "reader", context: "case", channelId: "support" });
  const edited = assign(base.rules, scope, ["0", "2", "2"], "deny");
  expect(edited.slice(0, 2)).toEqual(base.rules.slice(1));
  const delta = changes(base, edited, withActive(active, ["4"], false));
  expect(delta.rules.map((x) => [x.rule.bindingId, x.was, x.next])).toEqual([
    ["0", "allow", "deny"],
    ["2", "none", "deny"],
  ]);
  expect(delta.tools.map((x) => x.bindingId)).toEqual(["4"]);
  expect(active.has("4")).toBe(true);
  expect(assign(edited, scope, ["0", "2"], "none")).toEqual(base.rules.slice(1));
});

test("filters distinguish rule, activation and draft state across namespaced tools", () => {
  const tools: [HubTool, HubTool, HubTool] = [
    tool(0),
    { ...tool(1), source: "workspace" as const },
    { ...tool(2), name: "other.export", effect: "write" as const },
  ];
  expect(groupTools(tools).map((g) => [g.source, g.prefix])).toEqual([
    ["agent", "service"],
    ["workspace", "service"],
    ["agent", "other"],
  ]);
  const criteria = {
    search: "",
    source: "all",
    effect: "all",
    active: withActive(active, ["0"], false),
    changed: new Set(["1"]),
    selected: new Map([["0", "deny" as const]]),
    comparison: new Map([["1", "allow" as const]]),
  };
  expect(filterTools(tools, { ...criteria, filter: "off" })).toEqual([tools[0]]);
  expect(filterTools(tools, { ...criteria, filter: "deny" })).toEqual([tools[0]]);
  expect(filterTools(tools, { ...criteria, filter: "pendingChanges" })).toEqual([tools[1]]);
  expect(filterTools(tools, { ...criteria, filter: "differentRules" })).toEqual(tools.slice(0, 2));
  expect(filterTools(tools, { ...criteria, filter: "none", search: "CUSTOMER export", effect: "write" })).toEqual([
    tools[2],
  ]);
});

test("large catalogs render progressively, clear stale selection on search and select only matches", () => {
  let result: HubRule[] = [];
  const view = render(
    <I18nextProvider i18n={createI18n("en")}>
      <Catalog
        base={base}
        scope={scope}
        compare=""
        active={active}
        rules={base.rules}
        changed={new Set()}
        setRules={(v) => {
          result = v;
        }}
        setActive={() => {}}
      />
    </I18nextProvider>,
  );
  expect(view.container.querySelectorAll(".hub-tool")).toHaveLength(40);
  const group = view.getByRole("button", { name: /service/ });
  fireEvent.click(group);
  expect(group.getAttribute("aria-expanded")).toBe("false");
  expect(view.container.querySelectorAll(".hub-tool")).toHaveLength(0);
  fireEvent.click(group);
  expect(view.container.querySelectorAll(".hub-tool")).toHaveLength(40);
  fireEvent.click(view.getByRole("button", { name: /Show more tools/ }));
  expect(view.container.querySelectorAll(".hub-tool")).toHaveLength(80);
  fireEvent.click(view.getByRole("checkbox", { name: "Select all 120 results" }));
  expect(within(document.body).getByRole("toolbar").textContent).toContain("120 selected");
  fireEvent.change(view.getByRole("searchbox"), { target: { value: "read_11" } });
  expect(within(document.body).queryByRole("toolbar")).toBeNull();
  fireEvent.click(view.getByRole("checkbox", { name: "Select all 11 results" }));
  const bar = within(document.body).getByRole("toolbar");
  fireEvent.pointerDown(within(bar).getByRole("button", { name: "Edit selection" }), { button: 0, ctrlKey: false });
  fireEvent.click(within(document.body).getByRole("menuitem", { name: "Block" }));
  expect(result.filter((r) => r.decision === "deny").map((r) => r.bindingId)).toEqual([
    "11",
    "110",
    "111",
    "112",
    "113",
    "114",
    "115",
    "116",
    "117",
    "118",
    "119",
  ]);
  expect(result.slice(0, 3)).toEqual(base.rules);
}, 15000);
