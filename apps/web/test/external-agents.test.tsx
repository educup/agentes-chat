import { afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { createFakeApi, type FakeState, fakeAppsOf, ORG_ID, seedState } from "./fake-api";
import type { FakeApps } from "./fakes/apps";
import { pick } from "./new-agent-flow";
import { renderApp, screen, settle } from "./render";

/** Settings › Connectors › External agents and connecting an app as one on the consent page (ADR 0281). */

afterEach(() => cleanup());

const copied: string[] = [];
beforeAll(() => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (s: string) => void copied.push(s) },
  });
});

const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(4);
};
const section = () => within(document.querySelector(".settings__body") as HTMLElement);
const dialog = () => within(screen().getByRole("dialog"));
const byId = (id: string) => document.getElementById(id) as HTMLElement;

describe("Configurações › Conectores › Agentes externos", () => {
  test("a tab of Conectores: the MCP address, then adding one shows its token once", async () => {
    copied.length = 0;
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    expect(section().getByRole("tab", { name: "Agentes externos" }).getAttribute("aria-selected")).toBe("true");
    expect(document.querySelector(".settings__body")?.textContent).toContain("https://chat.example.com/mcp");
    expect(section().getByText("Nenhum agente externo ainda")).toBeTruthy();
    await click(section().getByRole("button", { name: "Adicionar agente externo" }));
    await act(async () => fireEvent.change(dialog().getByLabelText("Nome"), { target: { value: "Grok Bot" } }));
    // The handle follows the name until it is typed.
    expect((byId("external-handle") as HTMLInputElement).value).toBe("grok-bot");
    await act(async () =>
      fireEvent.change(byId("external-webhook-url"), {
        target: { value: "https://bot.example.com/r/1" },
      }),
    );
    await act(async () => fireEvent.change(byId("external-webhook-key"), { target: { value: "secret-key-1234" } }));
    await click(dialog().getByRole("button", { name: "Adicionar" }));
    expect(state.calls.find((c) => c.method === "externalAgents.create")?.args[1]).toEqual({
      name: "Grok Bot",
      handle: "grok-bot",
      webhookUrl: "https://bot.example.com/r/1",
      webhookKey: "secret-key-1234",
    });
    expect(screen().getByRole("dialog", { name: "Token de Grok Bot" })).toBeTruthy();
    await click(dialog().getByRole("button", { name: "Copiar token" }));
    expect(copied.at(-1)).toMatch(/^agx_/);
    await click(dialog().getByRole("button", { name: "Já copiei" }));
    const body = document.querySelector(".settings__body")?.textContent ?? "";
    expect(body).toContain("Grok Bot");
    expect(body).toContain("Webhook para bot.example.com");
    expect(body).not.toContain("secret-key-1234");
    expect(body).not.toContain(copied.at(-1) ?? "agx_");
  });
});

describe("/autorizar: connecting an app as an external agent", () => {
  const REQ = "0192f0a0-0000-7000-8000-000000000009";
  const AGENT = "00000000-0000-4000-9100-000000000001";
  let assign: Mock<(url: string | URL) => void>;
  beforeEach(() => {
    assign = spyOn(window.location, "assign").mockImplementation(() => {});
  });
  afterEach(() => assign.mockRestore());

  test("Conectar como picks the agent; Gerenciar is no longer offered and the decision names it", async () => {
    const state: FakeState = seedState();
    const api = createFakeApi(state);
    const apps = fakeAppsOf.get(api) as FakeApps;
    apps.addConsent(
      REQ,
      { name: "ChatGPT", host: "chatgpt.com", brand: "openai", returnsTo: "chatgpt.com" },
      {
        workspaces: [
          {
            id: ORG_ID,
            name: "Acme",
            logo: null,
            paused: false,
            current: true,
            externalAgents: [{ id: AGENT, name: "Dot", handle: "dot" }],
          },
        ],
      },
    );
    const consent = apps.consents.get(REQ);
    if (consent) consent.request.access.requested = ["read", "write", "manage"];
    await renderApp(`/autorizar?req=${REQ}`, { api });
    await settle(6);
    const page = document.querySelector(".consent-page") as HTMLElement;
    expect(within(page).getAllByRole("radio")).toHaveLength(3);
    await pick(within(page).getByRole("combobox", { name: "Conectar como" }), "Dot (@dot)");
    expect(page.textContent).toContain("O app lê e posta como Dot.");
    expect(within(page).getAllByRole("radio")).toHaveLength(2);
    await click(within(page).getByRole("button", { name: "Permitir" }));
    const decided = state.calls.filter((c) => c.method === "apps.decide").map((c) => c.args);
    expect(decided).toEqual([[REQ, { decision: "allow", orgId: ORG_ID, access: "write", agentId: AGENT }]]);
  });
});
