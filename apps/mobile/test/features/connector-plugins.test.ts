import { describe, expect, test } from "bun:test";
import type { Agent, ConnectorDef, PluginInstall, PluginRecipe } from "@agenteschat/client";
import { connectedItems } from "@agenteschat/client/lib/connected";
import { catalogShelves, categoryIcon, suggestionsOf } from "../../src/features/connectors/logic";
import {
  defaultPluginAgent,
  installLine,
  installOpens,
  isPluginTile,
  pluginAgents,
  pluginOfKey,
  pluginTiles,
  searchPlugins,
  xReturnSearch,
} from "../../src/features/connectors/plugins";

/*
 * Plugins (ADR 0280) in the phone's Conectores, as on the web: in the store beside the catalog's services, installed
 * on one agent through a sheet, their own group once installed.
 */

const recipe = (id: PluginRecipe["id"], over: Partial<PluginRecipe> = {}): PluginRecipe => ({
  id,
  category: "social",
  brand: id === "x-api" ? "x" : id,
  brandColor: "#000000",
  program: null,
  steps: ["keys", "program", "configure", "signIn", "check"],
  fields: [],
  notice: null,
  keyOnServer: false,
  ...over,
});

const install = (
  plugin: PluginInstall["plugin"],
  agentId: string,
  over: Partial<PluginInstall> = {},
): PluginInstall => ({
  id: `i-${plugin}-${agentId}`,
  plugin,
  agentId,
  status: "ready",
  step: null,
  account: null,
  error: null,
  version: null,
  machine: null,
  detail: {},
  installedByUserId: null,
  readyAt: null,
  checkedAt: null,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
  ...over,
});

const def = (id: string, over: Partial<ConnectorDef> = {}): ConnectorDef => ({
  id,
  label: id.charAt(0).toUpperCase() + id.slice(1),
  description: `${id} for Acme`,
  kind: "catalog",
  category: "dev",
  auth: ["oauth", "api_key"],
  oauthConfigured: true,
  available: true,
  serverUrl: `https://mcp.${id}.example/mcp`,
  iconUrl: `/connectors/${id}.svg`,
  brandColor: "#181717",
  scopes: [],
  tools: [],
  ...over,
});

describe("plugins in the store", () => {
  test("a tile per recipe, its key and mark, the agents it is on", () => {
    const tiles = pluginTiles(
      [recipe("x-api"), recipe("telegram", { category: "messaging", brand: "telegram" })],
      [install("x-api", "a1"), install("x-api", "a2", { status: "failed" })],
    );
    expect(tiles.map((p) => [p.id, p.iconUrl, p.category, [...p.on]])).toEqual([
      ["plugin:x-api", "/connectors/x.svg", "social", ["a1", "a2"]],
      ["plugin:telegram", "/connectors/telegram.svg", "messaging", []],
    ]);
    expect(tiles.every(isPluginTile)).toBe(true);
    expect(isPluginTile(def("github"))).toBe(false);
    expect(pluginOfKey(tiles, "plugin:telegram")?.recipe.id).toBe("telegram");
    expect(pluginOfKey(tiles, "telegram")).toBeUndefined();
  });

  test("X API first among the suggestions while no agent has it; then the services", () => {
    const catalog = ["instagram", "sentry", "linear"].map((id) => def(id));
    const items = connectedItems([], [], catalog);
    const fresh = pluginTiles([recipe("x-api")], []);
    expect(suggestionsOf(catalog, items, 3, fresh).map((d) => d.id)).toEqual(["plugin:x-api", "instagram", "sentry"]);
    const taken = pluginTiles([recipe("x-api")], [install("x-api", "a1")]);
    expect(suggestionsOf(catalog, items, 3, taken).map((d) => d.id)).toEqual(["instagram", "sentry", "linear"]);
    // Who doesn't manage connectors gets no plugins: the services alone, as before.
    expect(suggestionsOf(catalog, items, 3).map((d) => d.id)).toEqual(["instagram", "sentry", "linear"]);
  });

  test("their own shelves last (messaging, app stores), beside the services of a shared category", () => {
    const tiles = pluginTiles(
      [
        recipe("whatsapp", { category: "messaging" }),
        recipe("app-store-connect", { category: "appStores" }),
        recipe("x-api"),
      ],
      [],
    );
    const shelves = catalogShelves([def("github"), def("instagram", { category: "social" }), ...tiles]);
    expect(shelves.map((s) => [s.key, s.defs.map((d) => d.id)])).toEqual([
      ["dev", ["github"]],
      ["social", ["instagram", "plugin:x-api"]],
      ["messaging", ["plugin:whatsapp"]],
      ["appStores", ["plugin:app-store-connect"]],
    ]);
    expect(categoryIcon("messaging")).toBe("message");
    expect(categoryIcon("appStores")).toBe("phone");
  });

  test("search over a plugin's id and its words", () => {
    const tiles = pluginTiles([recipe("x-api"), recipe("telegram")], []);
    const shown = (p: (typeof tiles)[number]) => (p.recipe.id === "x-api" ? "X API posts" : "Telegram bot");
    expect(searchPlugins(tiles, "bot", shown).map((p) => p.id)).toEqual(["plugin:telegram"]);
    expect(searchPlugins(tiles, "  X-API ", shown).map((p) => p.id)).toEqual(["plugin:x-api"]);
    expect(searchPlugins(tiles, "", shown)).toHaveLength(2);
  });
});

describe("installing on an agent", () => {
  const agents: { id: string; canManage: boolean; builtin: Agent["builtin"] }[] = [
    { id: "a1", canManage: true, builtin: null },
    { id: "a2", canManage: true, builtin: null },
    { id: "a3", canManage: false, builtin: null },
    { id: "rh", canManage: true, builtin: "right_hand" },
  ];

  test("the team's agents this person manages; never a right hand", () => {
    expect(pluginAgents(agents).map((a) => a.id)).toEqual(["a1", "a2"]);
  });

  test("the one picked, else the first without the plugin, else the first", () => {
    const list = [{ id: "a1" }, { id: "a2" }];
    expect(defaultPluginAgent(list, new Set(), null)?.id).toBe("a1");
    expect(defaultPluginAgent(list, new Set(["a1"]), null)?.id).toBe("a2");
    expect(defaultPluginAgent(list, new Set(["a1", "a2"]), null)?.id).toBe("a1");
    expect(defaultPluginAgent(list, new Set(["a1"]), "a1")?.id).toBe("a1");
    expect(defaultPluginAgent([], new Set(), null)).toBeNull();
  });

  test("an installed row opens its install where it is, starts again when it stopped, else its screen", () => {
    expect(installOpens({ status: "installing" })).toBe("flow");
    expect(installOpens({ status: "waiting" })).toBe("flow");
    expect(installOpens({ status: "failed" })).toBe("again");
    expect(installOpens({ status: "broken" })).toBe("again");
    expect(installOpens({ status: "ready" })).toBe("page");
  });

  test("its line: the account and its state, in amber when it needs the person", () => {
    const words = { ready: "Em dia", installing: "Instalando", waiting: "Esperando você", stopped: "Parou" };
    expect(installLine({ status: "ready", account: "@acme" }, words)).toEqual({ text: "@acme · Em dia", amber: false });
    expect(installLine({ status: "ready", account: null }, words)).toEqual({ text: "Em dia", amber: false });
    expect(installLine({ status: "installing", account: null }, words)).toEqual({ text: "Instalando", amber: false });
    expect(installLine({ status: "waiting", account: null }, words)).toEqual({ text: "Esperando você", amber: true });
    expect(installLine({ status: "broken", account: "@acme" }, words)).toEqual({ text: "Parou", amber: true });
  });

  test("X's sign-in comes back to the app's own link, its query handed to the server", () => {
    expect(xReturnSearch("agenteschat://connectors/plugin-return?state=s1&code=c1")).toBe("?state=s1&code=c1");
    expect(xReturnSearch("agenteschat://connectors/plugin-return")).toBeNull();
    expect(xReturnSearch("agenteschat://connectors/oauth?state=s1&code=c1")).toBeNull();
  });
});
