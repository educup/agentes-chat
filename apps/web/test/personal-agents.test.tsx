import { afterEach, describe, expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { Agent } from "@agenteschat/client";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { NEW_AGENT_EVENT } from "../src/components/new-agent/events";
import {
  createFakeApi,
  ENG_ID,
  fakeMachinesOf,
  JOAOS_DOT_ID,
  MY_DOT_ID,
  meWithRole,
  ORG_ID,
  seedState,
  withPersonalAgents,
} from "./fake-api";
import { renderApp, screen, settle } from "./render";

/* Personal agents in the web app (ADR 0283 §4, §7, §9, §12): the label, mentions by the ids a message stored, the
 * picker's own group, the sidebar's section, "Para mim", the owner's page and the admin's pause. */

afterEach(() => cleanup());

const MINE = MY_DOT_ID;
const JOAOS = JOAOS_DOT_ID;
const world = () => withPersonalAgents(seedState());

const go = async (path: string, state = world()) => {
  const r = await renderApp(`/org/${ORG_ID}/${path}`, { api: createFakeApi(state) });
  await settle(8);
  return { ...r, state };
};
const composer = () => screen().getByRole("combobox", { name: /Mensagem para/ }) as HTMLTextAreaElement;
const typeIn = (el: HTMLTextAreaElement, value: string) =>
  act(async () => {
    fireEvent.change(el, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
  });

describe("a personal agent in a conversation", () => {
  test("someone else's mention reads whose it is, from the ids the message stored", async () => {
    await go(`c/${ENG_ID}`);
    const row = screen()
      .getByText(/resume o canal pra mim/)
      .closest("[data-message-id]") as HTMLElement | null;
    expect(row?.textContent ?? document.body.textContent).toContain("@Dot (de João)");
  });

  test("after the workspace took @dot, João's old @dot still reads as his, from the id it stored", async () => {
    const state = world();
    const joaos = state.agents.find((a) => a.id === JOAOS) as Agent;
    // Ceded (ADR 0283 §3): now @dot-2, the lost @dot sent for rendering only; the workspace's own Dot holds @dot.
    Object.assign(joaos, { handle: "dot-2", cededHandles: ["dot"] });
    const ada = state.agents.find((a) => a.name === "Ada") as Agent;
    state.agents.push({ ...ada, id: "00000000-0000-4000-8000-0000000000f3", name: "Dot", handle: "dot" });
    await go(`c/${ENG_ID}`, state);
    const row = screen()
      .getByText(/resume o canal pra mim/)
      .closest("[data-message-id]") as HTMLElement | null;
    expect(row?.textContent ?? document.body.textContent).toContain("@Dot (de João)");
  });

  test("the @ list offers my own personal agents in their group, never João's", async () => {
    await go(`c/${ENG_ID}`);
    await typeIn(composer(), "@do");
    const list = screen().getByRole("listbox", { name: "Pessoas e agentes" });
    expect(list.textContent).toContain("Seus agentes");
    const options = within(list)
      .getAllByRole("option")
      .map((o) => o.textContent ?? "");
    expect(options.filter((o) => o.includes("@dot"))).toHaveLength(1);
  });
});

describe("the sidebar", () => {
  test("my own personal agents have their section, above the team's", async () => {
    await go(`c/${ENG_ID}`);
    const section = document.body.querySelector('[data-section="mine"]') as HTMLElement | null;
    expect(section?.textContent).toContain("Seus agentes");
    expect(section?.textContent).toContain("Dot");
  });
});

describe("Criar agente", () => {
  test("'Para mim' makes my own agent, in my namespace", async () => {
    const { state } = await go(`c/${ENG_ID}`);
    await act(async () => window.dispatchEvent(new CustomEvent(NEW_AGENT_EVENT)));
    await settle(8);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Criar em / })));
    await settle(8);
    const dialog = screen().getByRole("dialog", { name: "Criar agente" });
    expect(within(dialog).getByRole("radio", { name: /Para mim/ })).toBeTruthy();
    await act(async () => fireEvent.click(within(dialog).getByRole("button", { name: "Continuar" })));
    await settle(4);
    const form = screen().getByRole("dialog", { name: "Para mim" });
    await act(async () => fireEvent.change(within(form).getByLabelText("Nome"), { target: { value: "Dot" } }));
    // @dot is already one of mine: the field says so and Create waits.
    expect(form.textContent).toContain("@dot");
    await act(async () => fireEvent.change(within(form).getByLabelText("Nome"), { target: { value: "Rita" } }));
    await act(async () => fireEvent.click(within(form).getByRole("button", { name: "Criar agente" })));
    await settle(8);
    const made = state.calls.find((c) => c.method === "agents.create")?.args[1] as {
      scope?: string;
      handle?: string;
      credentialId?: unknown;
    };
    expect(made?.scope).toBe("personal");
    expect(made?.handle).toBe("rita");
    expect(made?.credentialId).toBeUndefined();
    expect(state.agents.some((a) => a.name === "Rita" && a.scope === "personal")).toBe(true);
  });

  test("a server without personal agents opens today's dialog", async () => {
    const state = world();
    state.instanceApi = 1;
    await go(`c/${ENG_ID}`, state);
    await act(async () => window.dispatchEvent(new CustomEvent(NEW_AGENT_EVENT)));
    await settle(8);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Criar em / })));
    await settle(8);
    expect(screen().queryByRole("radio", { name: /Para mim/ })).toBeNull();
  });
});

describe("its page", () => {
  test("its owner reads 'Pessoal'; who talks to it and its budget are fixed, so not shown", async () => {
    await go(`agents/${MINE}?tab=settings`);
    expect(document.body.textContent).toContain("Pessoal");
    expect(screen().queryByRole("heading", { name: /Quem pode falar/ })).toBeNull();
    expect(screen().queryByRole("heading", { name: "Orçamento" })).toBeNull();
  });

  test("an admin pauses someone's personal agent from its ⋯", async () => {
    const state = world();
    const joaos = state.agents.find((a) => a.id === JOAOS) as Agent;
    Object.assign(joaos, { seesDetails: true, listed: true, instructions: "Ajudo o João." });
    await go(`agents/${JOAOS}`, state);
    expect(document.body.textContent).toContain("Pessoal (de João)");
    await act(async () =>
      fireEvent.pointerDown(screen().getByRole("button", { name: "Mais ações" }), { button: 0, ctrlKey: false }),
    );
    await settle(2);
    await act(async () => fireEvent.click(screen().getByRole("menuitem", { name: "Pausar" })));
    await settle(4);
    expect(
      state.calls.some((c) => c.method === "agents.setAdminHold" && c.args[1] === JOAOS && c.args[2] === true),
    ).toBe(true);
  });
});

describe("phase 3 review", () => {
  test("someone else's personal agent's memory page isn't there, admins included", async () => {
    const state = world();
    const joaos = state.agents.find((a) => a.id === JOAOS) as Agent;
    Object.assign(joaos, { seesDetails: true, listed: true });
    const [first] = state.memories;
    if (first) state.memories.push({ ...first, id: "mem-personal", agentId: JOAOS, text: "O cofre abre com 4321." });
    await go(`agents/${JOAOS}/memory`, state);
    expect(document.body.textContent).toContain("Este agente não existe");
    expect(document.body.textContent).not.toContain("4321");
  });

  test("an admin's view of it is its configuration only: no Memory, runs, approvals or usage", async () => {
    const state = world();
    Object.assign(state.agents.find((a) => a.id === JOAOS) as Agent, { seesDetails: true, listed: true });
    // Its last run late on a UTC day: the server sends the admin that day alone.
    state.agentLastActivity = { [JOAOS]: "2026-12-09T23:30:00.000Z" };
    await go(`agents/${JOAOS}?tab=memory`, state);
    expect(screen().queryByRole("tab", { name: /Memória/ })).toBeNull();
    // Its configuration only: no Overview (its runs, approvals waiting), Activity, Access (its rules) or usage.
    const tabs = screen()
      .getAllByRole("tab")
      .map((t) => t.textContent?.replace(/\d+$/, "") ?? "");
    expect(tabs).toHaveLength(2);
    expect(tabs.some((t) => /Atividade|Visão geral|Acesso|Uso/.test(t))).toBe(false);
    // The day it was last active, never a time or "há 2 h", and nothing of its work.
    expect(document.body.textContent).toContain("Ativo em 9 dez");
    expect(document.body.textContent).not.toMatch(/Ativo há/);
    // Read only, and it says its owner alone changes it: never "admins".
    expect(document.body.textContent).toContain("Um agente pessoal só fala com quem o criou");
    expect(document.body.textContent).not.toMatch(/Só admins mudam|Quem edita: admins/);
    // Its owner's own has it.
    cleanup();
    await go(`agents/${MINE}`);
    expect(screen().getByRole("tab", { name: /Memória/ })).toBeTruthy();
  });

  test("its profile card names whose it is", async () => {
    await go(`c/${ENG_ID}`);
    const chip = Array.from(document.querySelectorAll(".profile-trigger--mention")).find((b) =>
      b.textContent?.includes("@Dot (de João)"),
    ) as HTMLElement;
    await act(async () => fireEvent.click(chip));
    await settle(6);
    const card = screen().getByRole("dialog", { name: "Perfil" });
    expect(card.querySelector(".profile-card__name")?.textContent).toBe("Dot (de João)");
  });

  test("a plan that fails to set keeps the agent made and retries only its AI", async () => {
    const state = world();
    // A plan of Walter's own: "Quem pensa" starts on it.
    state.brainMachines = [
      {
        machineId: "machine_mini",
        name: "Mac mini",
        online: true,
        options: [{ kind: "claude_code", available: true, models: [], defaultModel: null }],
      },
    ];
    const api = createFakeApi(state);
    fakeMachinesOf.get(api)?.setAiAccounts({
      accounts: [
        {
          id: "acct_1",
          kind: "claude_code",
          label: "Claude",
          email: "walter@acme.com.br",
          plan: "max",
          status: "active",
          ownerId: "u-walter",
          ownerName: "Walter",
          mine: true,
          usedBy: [],
          usage: null,
          provider: null,
          keyHint: null,
          machineId: "machine_mini",
          computer: "Mac mini",
        },
      ],
      computers: [],
    });
    let fail = true;
    const setBrain = api.agents.setBrain.bind(api.agents);
    api.agents.setBrain = async (...args: Parameters<typeof setBrain>) => {
      if (fail) throw new Error("plano fora do ar");
      return setBrain(...args);
    };
    const setTarget = api.sandbox.setTarget.bind(api.sandbox);
    api.sandbox.setTarget = async (...args: Parameters<typeof setTarget>) => {
      if (fail) throw new Error("plano fora do ar");
      return setTarget(...args);
    };
    await renderApp(`/org/${ORG_ID}/c/${ENG_ID}`, { api });
    await settle(8);
    await act(async () => window.dispatchEvent(new CustomEvent(NEW_AGENT_EVENT)));
    await settle(8);
    await act(async () => fireEvent.click(screen().getByRole("button", { name: /^Criar em / })));
    await settle(8);
    await act(async () =>
      fireEvent.click(within(screen().getByRole("dialog")).getByRole("button", { name: "Continuar" })),
    );
    await settle(4);
    const form = screen().getByRole("dialog", { name: "Para mim" });
    await act(async () => fireEvent.change(within(form).getByLabelText("Nome"), { target: { value: "Rita" } }));
    await act(async () => fireEvent.click(within(form).getByRole("button", { name: "Criar agente" })));
    await settle(8);
    const made = state.calls.filter((c) => c.method === "agents.create");
    expect(made).toHaveLength(1);
    expect(form.textContent).toContain("Rita foi criado, mas a IA não foi configurada");
    fail = false;
    await act(async () => fireEvent.click(within(form).getByRole("button", { name: "Tentar de novo" })));
    await settle(8);
    expect(state.calls.filter((c) => c.method === "agents.create")).toHaveLength(1);
    expect(screen().queryByRole("dialog", { name: "Para mim" })).toBeNull();
  });
});

describe("phase 3, third review", () => {
  test("an old @ whose personal agent ceded its handle and was archived never reads as the person who has it now", async () => {
    const state = world();
    // João's Dot is archived; Walter's handle is the @ it once had, and the message stored no person.
    state.agents = state.agents.filter((a) => a.id !== JOAOS);
    state.former = [
      { id: JOAOS, name: "Dot", role: "", appearance: null, deleted: false, handle: "dot-2", cededHandles: ["walter"] },
    ];
    state.messages.push({
      id: "m-ceded",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "person", id: "u-joao" },
      body: "@walter me lembra disso amanhã",
      mentionedAgentIds: [JOAOS],
      mentionedUserIds: [],
      agentRunId: null,
      createdAt: new Date().toISOString(),
    });
    await go(`c/${ENG_ID}`, state);
    const row = screen()
      .getByText(/me lembra disso amanhã/)
      .closest("[data-message-id]") as HTMLElement;
    expect(row.querySelector(".ac-mention--me")).toBeNull();
    expect(row.querySelector(".profile-trigger--mention")).toBeNull();
  });

  test("an archived agent's old @ still names it, by name and with nothing to open, after another agent took it", async () => {
    const state = world();
    const ada = state.agents.find((a) => a.name === "Ada") as Agent;
    const bia = "00000000-0000-4000-8000-0000000000f4";
    // Bia was archived; Bianca, a new agent, took @bia since.
    state.former = [{ id: bia, name: "Bia", role: "", appearance: null, deleted: false, handle: "bia" }];
    state.agents.push({ ...ada, id: "00000000-0000-4000-8000-0000000000f5", name: "Bianca", handle: "bia" });
    state.messages.push({
      id: "m-reused",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "person", id: "u-joao" },
      body: "@bia fecha o relatório",
      mentionedAgentIds: [bia],
      mentionedUserIds: [],
      agentRunId: null,
      createdAt: new Date().toISOString(),
    });
    await go(`c/${ENG_ID}`, state);
    const row = screen()
      .getByText(/fecha o relatório/)
      .closest("[data-message-id]") as HTMLElement;
    expect(row.textContent).toContain("@Bia");
    expect(row.textContent).not.toContain("Bianca");
    expect(row.querySelector(".profile-trigger--mention")).toBeNull();
  });

  test("a person's stored mention still reaches them after their handle changed", async () => {
    const state = world();
    state.messages.push({
      id: "m-renamed",
      channelId: ENG_ID,
      threadId: null,
      author: { type: "person", id: "u-joao" },
      body: "@walter_antigo revisa o PR",
      mentionedAgentIds: [],
      mentionedUserIds: ["u-walter"],
      agentRunId: null,
      createdAt: new Date().toISOString(),
    });
    await go(`c/${ENG_ID}`, state);
    const row = screen()
      .getByText(/revisa o PR/)
      .closest(".ac-msg") as HTMLElement;
    expect(row.className).toContain("ac-msg--mentions-me");
    // The old handle names nobody now: plain text, no name and nothing to open.
    expect(row.textContent).toContain("@walter_antigo");
    expect(row.querySelector(".profile-trigger--mention")).toBeNull();
  });

  /** Walter's or João's message with `body`, storing `people` as the ones it named. */
  const said = (id: string, author: string, body: string, people: string[], createdAt = new Date().toISOString()) => ({
    id,
    channelId: ENG_ID,
    threadId: null,
    author: { type: "person" as const, id: author },
    body,
    mentionedAgentIds: [],
    mentionedUserIds: people,
    agentRunId: null,
    createdAt,
  });
  const rowOf = (words: RegExp) => screen().getByText(words).closest("[data-message-id]") as HTMLElement;

  test("someone outside the conversation and the author's own @ keep their chip, though the message stored nobody", async () => {
    const state = world();
    // João isn't told (not stored), Walter wrote his own @: both read as them, with their card.
    state.messages.push(said("m-outside", "u-walter", "@joao olha o contrato", []));
    state.messages.push(said("m-self", "u-joao", "@joao lembrete de amanhã", []));
    await go(`c/${ENG_ID}`, state);
    for (const words of [/olha o contrato/, /lembrete de amanhã/]) {
      const row = rowOf(words);
      expect(row.textContent).toContain("@João");
      expect(row.querySelector(".profile-trigger--mention")).not.toBeNull();
    }
    // "Mentions me" follows only what it stored.
    expect(rowOf(/olha o contrato/).closest(".ac-msg")?.className).not.toContain("ac-msg--mentions-me");
  });

  test("a chip of mine is styled as mentioning me only when the message stored me", async () => {
    const state = world();
    // My own @ (I'm never stored as mentioned in my message), and João's @walter that stored nobody: my chip, plain.
    state.messages.push(said("m-mine", "u-walter", "@walter nota pra mim", []));
    state.messages.push(said("m-unstored", "u-joao", "@walter sem aviso", []));
    // João's @walter that stored me: my chip, styled as mine.
    state.messages.push(said("m-stored", "u-joao", "@walter com aviso", ["u-walter"]));
    await go(`c/${ENG_ID}`, state);
    for (const words of [/nota pra mim/, /sem aviso/]) {
      const row = rowOf(words);
      expect(row.textContent).toContain("@Walter");
      expect(row.querySelector(".ac-mention--me")).toBeNull();
    }
    expect(rowOf(/com aviso/).querySelector(".ac-mention--me")).not.toBeNull();
  });

  test("a ceded @ of mine names the agent the message stored, in the row and the chip; a later one names me", async () => {
    // João's Dot had @walter until the workspace took it for Walter (me): it gave it up (`cededHandles`).
    const state = world();
    Object.assign(state.agents.find((a) => a.id === JOAOS) as Agent, { cededHandles: ["walter"] });
    // Written to his Dot before: it stored the agent, not me.
    state.messages.push({
      ...said("m-row-agent", "u-joao", "@walter linha do agente", []),
      mentionedAgentIds: [JOAOS],
    });
    // Written to me after: it stored me.
    state.messages.push(said("m-row-mine", "u-joao", "@walter linha minha", ["u-walter"]));
    await go(`c/${ENG_ID}`, state);
    const row = (words: RegExp) => screen().getByText(words).closest(".ac-msg") as HTMLElement;
    expect(row(/linha do agente/).className).not.toContain("ac-msg--mentions-me");
    expect(row(/linha do agente/).textContent).toContain("@Dot (de João)");
    expect(row(/linha do agente/).querySelector(".ac-mention--me")).toBeNull();
    expect(row(/linha minha/).className).toContain("ac-msg--mentions-me");
    expect(row(/linha minha/).textContent).toContain("@Walter");
  });

  test("a legacy message that stored nobody: my chip and my row are mine, unless my handle is one a personal agent gave up", async () => {
    const legacy = (state: ReturnType<typeof world>, id: string, words: string) => {
      const { mentionedUserIds: _none, ...old } = said(id, "u-joao", `@walter ${words}`, []);
      state.messages.push(old);
    };
    const plain = world();
    legacy(plain, "m-legacy", "mensagem antiga");
    await go(`c/${ENG_ID}`, plain);
    expect(rowOf(/mensagem antiga/).querySelector(".ac-mention--me")).not.toBeNull();
    expect(
      (
        screen()
          .getByText(/mensagem antiga/)
          .closest(".ac-msg") as HTMLElement
      ).className,
    ).toContain("ac-msg--mentions-me");
    cleanup();
    // João's personal agent once had @walter: whose it named can't be told, so the chip is plain and the row isn't a
    // mention of me, alike (one resolver).
    const ceded = world();
    Object.assign(ceded.agents.find((a) => a.id === JOAOS) as Agent, { cededHandles: ["walter"] });
    legacy(ceded, "m-legacy-ceded", "mensagem antiga");
    await go(`c/${ENG_ID}`, ceded);
    const row = rowOf(/mensagem antiga/);
    expect(row.textContent).toContain("@walter");
    expect(row.textContent).not.toContain("@Walter");
    expect(row.querySelector(".profile-trigger--mention")).toBeNull();
    expect(
      (
        screen()
          .getByText(/mensagem antiga/)
          .closest(".ac-msg") as HTMLElement
      ).className,
    ).not.toContain("ac-msg--mentions-me");
  });

  test("a legacy @ written before its holder joined: no chip, no row highlight, alike", async () => {
    const state = world();
    // An older server's message (no stored people) from before Walter (me) joined.
    const { mentionedUserIds: _none, ...old } = said(
      "m-legacy-before-me",
      "u-joao",
      "@walter recado antigo",
      [],
      "2020-01-01T00:00:00.000Z",
    );
    state.messages.push(old);
    await go(`c/${ENG_ID}`, state);
    const row = screen()
      .getByText(/recado antigo/)
      .closest(".ac-msg") as HTMLElement;
    expect(row.textContent).toContain("@walter");
    expect(row.textContent).not.toContain("@Walter");
    expect(row.querySelector(".ac-mention--me")).toBeNull();
    expect(row.className).not.toContain("ac-msg--mentions-me");
  });

  test("two agents a message stored swap a handle: the one that had it when written keeps it", async () => {
    const state = world();
    const ada = state.agents.find((a) => a.name === "Ada") as Agent;
    const mine = state.agents.find((a) => a.id === MINE) as Agent;
    // `@dot @ada` stored my Dot and Ada; since, my Dot gave @dot up and Ada took it.
    state.messages.push({
      ...said("m-swap", "u-joao", "@dot e @ada vejam isso", []),
      mentionedAgentIds: [MINE, ada.id],
    });
    Object.assign(mine, { handle: "dot-2", cededHandles: ["dot"] });
    Object.assign(ada, { handle: "dot", previousHandles: ["ada"] });
    await go(`c/${ENG_ID}`, state);
    const row = rowOf(/vejam isso/);
    const chips = [...row.querySelectorAll(".ac-mention")].map((c) => c.textContent);
    expect(chips).toEqual(["@Dot", "@Ada"]);
  });

  test("someone else's archived personal agent, as a member saw it: by its name, with nothing to open", async () => {
    const state = world();
    meWithRole(state, []);
    const lia = "00000000-0000-4000-8000-0000000000f7";
    state.former = [
      {
        id: lia,
        name: "Lia",
        role: "",
        appearance: null,
        deleted: false,
        handle: "lia",
        cededHandles: [],
        listed: false,
      },
    ];
    state.messages.push({ ...said("m-lia", "u-joao", "@lia arquiva isso", []), mentionedAgentIds: [lia] });
    await go(`c/${ENG_ID}`, state);
    const row = rowOf(/arquiva isso/);
    expect(row.textContent).toContain("@Lia");
    expect(row.querySelector(".profile-trigger--mention")).toBeNull();
  });

  test("per token: João's own Dot and his own @ in one message each keep their chip", async () => {
    const state = world();
    // An ordinary member: João's Dot is unlisted to me.
    meWithRole(state, []);
    state.messages.push({ ...said("m-per-token", "u-joao", "@dot avisa o @joao", []), mentionedAgentIds: [JOAOS] });
    await go(`c/${ENG_ID}`, state);
    const row = rowOf(/avisa o/);
    expect(row.textContent).toContain("@Dot (de João)");
    expect(row.textContent).toContain("@João");
    // His Dot is unlisted to me: nothing to open there; João himself opens.
    expect(row.querySelectorAll(".profile-trigger--mention")).toHaveLength(1);
  });

  test("a handle that changed hands never names its holder now: plain, no name, nothing to open", async () => {
    const plainIn = (row: HTMLElement) => {
      expect(row.textContent).toContain("@joao");
      expect(row.textContent).not.toContain("@João");
      expect(row.querySelector(".profile-trigger--mention")).toBeNull();
    };
    // Written before João joined, to whoever held @joao then.
    const before = world();
    before.messages.push(
      said("m-before", "u-walter", "@joao confere o contrato", ["u-someone-before"], "2020-01-01T00:00:00.000Z"),
    );
    await go(`c/${ENG_ID}`, before);
    plainIn(rowOf(/confere o contrato/));
    cleanup();
    // João's personal Dot gave @joao up to the workspace for him: an old @joao that stored the Dot names the Dot, by its
    // history, with no time needed; the same @ written to him after it (it stored him) is his.
    const ceded = world();
    Object.assign(ceded.agents.find((a) => a.id === JOAOS) as Agent, { cededHandles: ["joao"] });
    ceded.messages.push({
      ...said("m-ceded-before", "u-walter", "@joao antes da troca", []),
      mentionedAgentIds: [JOAOS],
    });
    ceded.messages.push(said("m-ceded-after", "u-walter", "@joao depois da troca", ["u-joao"]));
    await go(`c/${ENG_ID}`, ceded);
    expect(rowOf(/antes da troca/).textContent).toContain("@Dot (de João)");
    const after = rowOf(/depois da troca/);
    expect(after.textContent).toContain("@João");
    expect(after.querySelector(".profile-trigger--mention")).not.toBeNull();
    cleanup();
    // The same words with João stored: his name, and his card to open.
    const his = world();
    his.messages.push(said("m-his", "u-walter", "@joao confere o contrato", ["u-joao"]));
    await go(`c/${ENG_ID}`, his);
    const row = rowOf(/confere o contrato/);
    expect(row.textContent).toContain("@João");
    expect(row.querySelector(".profile-trigger--mention")).not.toBeNull();
  });

  test("an admin's view fetches nothing of its work", async () => {
    const state = world();
    Object.assign(state.agents.find((a) => a.id === JOAOS) as Agent, { seesDetails: true, listed: true });
    const api = createFakeApi(state);
    const asked: string[] = [];
    const spy = <T extends object>(part: T, name: keyof T & string, label: string) => {
      const real = part[name] as unknown as (...a: unknown[]) => unknown;
      (part as Record<string, unknown>)[name] = (...a: unknown[]) => {
        if (a[1] === JOAOS || (a[1] as { agentId?: string } | undefined)?.agentId === JOAOS) asked.push(label);
        return real.apply(part, a);
      };
    };
    spy(api.access, "get", "access");
    spy(api.repositories, "get", "repositories");
    spy(api.skills, "forAgent", "skills");
    spy(api.agents, "runs", "runs");
    spy(api.memory, "list", "memory");
    await renderApp(`/org/${ORG_ID}/agents/${JOAOS}`, { api });
    await settle(8);
    expect(asked).toEqual([]);
  });
});
