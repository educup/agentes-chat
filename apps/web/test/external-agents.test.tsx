import { afterEach, beforeAll, beforeEach, describe, expect, type Mock, spyOn, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { act, cleanup, fireEvent, within } from "@testing-library/react";
import {
  createFakeApi,
  type FakeState,
  fakeAppsOf,
  fakeExternalAgentsOf,
  meWithRole,
  ORG_ID,
  seedState,
} from "./fake-api";
import type { FakeApps } from "./fakes/apps";
import type { FakeExternalAgents } from "./fakes/external-agents";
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
const choice = (title: string) =>
  dialog()
    .getAllByRole("radio")
    .find((r) => r.textContent?.startsWith(title)) as HTMLElement;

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
    // ChatGPT's guided steps first; Grok Bot's webhook asks for its address and key.
    expect(dialog().getByRole("list", { name: "Passos" }).textContent).toContain("Add custom MCP server");
    await click(choice("Grok Bot"));
    expect((dialog().getByLabelText("Nome") as HTMLInputElement).value).toBe("Grok");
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
      template: "grok",
      webhookUrl: "https://bot.example.com/r/1",
      webhookAuth: "bearer",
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

describe("a member's own external agent (ADR 0283 §10)", () => {
  test("a member without Gerenciar agentes sees the tab and adds one for themselves, tagged Pessoal", async () => {
    const state = seedState();
    meWithRole(state, []);
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    expect(section().getByRole("tab", { name: "Agentes externos" }).getAttribute("aria-selected")).toBe("true");
    await click(section().getByRole("button", { name: "Adicionar agente externo" }));
    await click(choice("Manual / genérico"));
    // No choice of whose it is: the dialog says it is theirs.
    expect(dialog().queryByText("Para o workspace")).toBeNull();
    expect(screen().getByRole("dialog").textContent).toContain("Só você fala com ele");
    await act(async () => fireEvent.change(dialog().getByLabelText("Nome"), { target: { value: "Dot" } }));
    await click(dialog().getByRole("button", { name: "Adicionar" }));
    expect(state.calls.find((c) => c.method === "externalAgents.create")?.args[1]).toEqual({
      name: "Dot",
      handle: "dot",
      scope: "personal",
    });
    await click(dialog().getByRole("button", { name: "Já copiei" }));
    expect(document.querySelector(".settings__body")?.textContent).toContain("Pessoal");
  });

  test("who manages agents picks Para mim or Para o workspace", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    await click(section().getByRole("button", { name: "Adicionar agente externo" }));
    await click(dialog().getByRole("radio", { name: /Para mim/ }));
    await act(async () => fireEvent.change(dialog().getByLabelText("Nome"), { target: { value: "Dot" } }));
    await click(dialog().getByRole("button", { name: "Adicionar" }));
    expect(state.calls.find((c) => c.method === "externalAgents.create")?.args[1]).toMatchObject({ scope: "personal" });
  });
});

describe("Manual / genérico, the signed webhook and the test wake (ADR 0281 §5)", () => {
  test("by hand: the raw pieces, a signed webhook whose secret shows once after the token", async () => {
    copied.length = 0;
    const state = seedState();
    const api = createFakeApi(state);
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    await click(section().getByRole("button", { name: "Adicionar agente externo" }));
    await click(choice("Manual / genérico"));
    const body = dialog();
    expect(body.getByRole("link", { name: "JSON Schema do chamado" }).getAttribute("href")).toBe(
      "https://chat.example.com/api/external-agents/wake.schema.json",
    );
    await act(async () => fireEvent.change(body.getByLabelText("Nome"), { target: { value: "Hook Bot" } }));
    await act(async () =>
      fireEvent.change(byId("external-webhook-url"), { target: { value: "https://hooks.example.com/in" } }),
    );
    await pick(body.getByRole("combobox", { name: "Autenticação" }), "Assinado (Standard Webhooks)");
    // Signed: no key to paste, the server makes the secret.
    expect(document.getElementById("external-webhook-key")).toBeNull();
    await act(async () =>
      fireEvent.change(byId("external-webhook-body"), { target: { value: '{"text": "{{snippet}}"}' } }),
    );
    await click(body.getByRole("button", { name: "Adicionar" }));
    expect(state.calls.find((c) => c.method === "externalAgents.create")?.args[1]).toEqual({
      name: "Hook Bot",
      handle: "hook-bot",
      webhookUrl: "https://hooks.example.com/in",
      webhookAuth: "hmac",
      webhookBody: '{"text": "{{snippet}}"}',
    });
    expect(screen().getByRole("dialog", { name: "Token de Hook Bot" })).toBeTruthy();
    await click(dialog().getByRole("button", { name: "Copiar token" }));
    await click(dialog().getByRole("button", { name: "Já copiei" }));
    expect(screen().getByRole("dialog", { name: "Segredo de assinatura de Hook Bot" })).toBeTruthy();
    await click(dialog().getByRole("button", { name: "Copiar token" }));
    expect(copied.at(-1)).toMatch(/^whsec_/);
    await click(dialog().getByRole("button", { name: "Já copiei" }));
    expect(document.querySelector(".settings__body")?.textContent).not.toContain(copied.at(-1) ?? "whsec_");
  });

  test("closing while the agent is being made or a signed webhook saved never loses what shows once", async () => {
    copied.length = 0;
    const state = seedState();
    const api = createFakeApi(state);
    const fake = fakeExternalAgentsOf.get(api) as FakeExternalAgents;
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    await click(section().getByRole("button", { name: "Adicionar agente externo" }));
    await click(choice("Manual / genérico"));
    await act(async () => fireEvent.change(dialog().getByLabelText("Nome"), { target: { value: "Hook Bot" } }));
    let open: () => void = () => {};
    fake.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    await click(dialog().getByRole("button", { name: "Adicionar" }));
    // Esc and the close button while it is pending: the dialog stays until the answer comes.
    await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await click(dialog().getByRole("button", { name: "Fechar" }));
    expect(screen().getByRole("dialog", { name: "Adicionar agente externo" })).toBeTruthy();
    await act(async () => open());
    await settle(6);
    expect(screen().getByRole("dialog", { name: "Token de Hook Bot" })).toBeTruthy();
    await click(dialog().getByRole("button", { name: "Copiar token" }));
    await click(dialog().getByRole("button", { name: "Já copiei" }));
    // A webhook saved signed: its new secret shows even when closing was tried meanwhile.
    fake.gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const more = section().getByRole("button", { name: "Ações de Hook Bot" });
    await act(async () => fireEvent.keyDown(more, { key: "Enter" }));
    await settle(2);
    await click(screen().getByRole("menuitem", { name: "Webhook" }));
    await act(async () =>
      fireEvent.change(byId("external-webhook-url"), { target: { value: "https://hooks.example.com/in" } }),
    );
    await pick(dialog().getByRole("combobox", { name: "Autenticação" }), "Assinado (Standard Webhooks)");
    await click(dialog().getByRole("button", { name: "Salvar" }));
    await act(async () => fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" }));
    await act(async () => open());
    await settle(6);
    expect(screen().getByRole("dialog", { name: "Segredo de assinatura de Hook Bot" })).toBeTruthy();
    fake.gate = undefined;
  });

  test("Enviar chamado de teste shows how each transport took it, never the answer", async () => {
    const state = seedState();
    const api = createFakeApi(state);
    const fake = fakeExternalAgentsOf.get(api) as FakeExternalAgents;
    await api.externalAgents.create(ORG_ID, {
      name: "Grok Bot",
      handle: "grok-bot",
      webhookUrl: "https://bot.example.com/r/1",
      webhookKey: "example-key-1234",
    });
    fake.testResults = [{ via: "webhook", host: "bot.example.com", status: 404, error: "http_404" }];
    await renderApp(`/org/${ORG_ID}/settings/external`, { api });
    await settle(6);
    const more = section().getByRole("button", { name: "Ações de Grok Bot" });
    await act(async () => fireEvent.keyDown(more, { key: "Enter" }));
    await settle(2);
    await click(screen().getByRole("menuitem", { name: "Enviar chamado de teste" }));
    const shown = screen().getByRole("dialog", { name: "Chamado de teste para Grok Bot" });
    expect(shown.textContent).toContain("Webhook para bot.example.com: Falhou: O destino retornou HTTP 404.");
    expect(shown.textContent).not.toContain("http_404");
    expect(state.calls.filter((c) => c.method === "externalAgents.testWake")).toHaveLength(1);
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

  test("+ Novo agente pessoal: the person's own listed first, and a new one asked for by name of the app", async () => {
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
            externalAgents: [{ id: AGENT, name: "Dot", handle: "dot", personal: true }],
            newPersonalAgent: true,
          },
        ],
      },
    );
    await renderApp(`/autorizar?req=${REQ}`, { api });
    await settle(6);
    const page = document.querySelector(".consent-page") as HTMLElement;
    await pick(within(page).getByRole("combobox", { name: "Conectar como" }), "+ Novo agente pessoal");
    expect(page.textContent).toContain("Um agente pessoal chamado ChatGPT é criado para você");
    await click(within(page).getByRole("button", { name: "Permitir" }));
    const decided = state.calls.filter((c) => c.method === "apps.decide").map((c) => c.args);
    expect(decided).toEqual([[REQ, { decision: "allow", orgId: ORG_ID, access: "write", newPersonalAgent: true }]]);
  });
});

test("T3 Code starts with a personal agent and opens connection settings", async () => {
  const state = seedState();
  const api = createFakeApi(state);
  await renderApp(`/org/${ORG_ID}/settings/external`, { api });
  await settle(6);
  expect(section().queryByRole("button", { name: "Adicionar T3 Code" })).toBeNull();
  await click(section().getByRole("button", { name: "Adicionar agente externo" }));
  await click(choice("T3 Code"));
  expect(choice("Para mim").getAttribute("aria-checked")).toBe("true");
  await act(async () => fireEvent.change(byId("t3-name"), { target: { value: "Sample" } }));
  await act(async () => fireEvent.change(byId("t3-handle"), { target: { value: "sample" } }));
  await click(dialog().getByRole("button", { name: "Adicionar" }));
  expect(byId("t3-url")).toBeTruthy();
});
