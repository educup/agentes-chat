import { afterEach, expect, mock, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { SocketFactory } from "@agenteschat/client";
import { LOCALE_CODES } from "@agenteschat/i18n/locale";
import { act, cleanup, fireEvent } from "@testing-library/react";
import { createFakeApi, FAKE_VIEW_SESSION, type FakeState, seedState } from "./fake-api";
import { fakeSockets } from "./fake-socket";
import { renderApp, screen, settle, showIn } from "./render";
import { screenOf, TASK, VIEW_TOKEN, viewOf, viewState } from "./view-fixtures";

/** A person's socket to the screen, as the page opens it: its address and the subprotocols it named. */
class ScreenSocket {
  binaryType = "blob";
  readyState = 1;
  sent: unknown[] = [];
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  constructor(
    readonly url: string,
    readonly protocols: string[] | undefined,
  ) {}
  addEventListener(type: string, fn: (e: unknown) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  send(data: unknown) {
    this.sent.push(data);
  }
  close() {}
}

/** noVNC as the screen drives it: a canvas of the desktop's size, the keys it was sent, and `emit` to play its events. */
class FakeRfb {
  static all: FakeRfb[] = [];
  viewOnly = false;
  keys: string[] = [];
  readonly canvas = document.createElement("canvas");
  private listeners = new Map<string, ((e: Event) => void)[]>();
  constructor(readonly el: HTMLElement) {
    FakeRfb.all.push(this);
    this.canvas.width = 1280;
    this.canvas.height = 900;
    this.canvas.addEventListener("keydown", (e) => this.keys.push(`typed ${(e as KeyboardEvent).key}`));
    el.appendChild(this.canvas);
  }
  addEventListener(type: string, fn: (e: Event) => void) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  emit(type: string) {
    for (const fn of this.listeners.get(type) ?? []) fn(new CustomEvent(type));
  }
  sendKey(_keysym: number, code: string | null) {
    this.keys.push(`key ${code}`);
  }
  clipboardPasteFrom() {}
  disconnect() {
    this.canvas.remove();
  }
}
mock.module("@novnc/novnc", () => ({ default: FakeRfb }));

afterEach(() => {
  cleanup();
  FakeRfb.all = [];
  window.sessionStorage.clear();
  window.location.hash = "";
});

const SOURCE = "https://github.com/educup/agentes-chat/tree/example-revision";
const calls = (state: FakeState, method: string) => state.calls.filter((c) => c.method === method).map((c) => c.args);

/** The page as the chat app's browser opens it: signed out, the link's token after the `#`. */
async function open(view: FakeState["view"], options: { token?: string | null; search?: string } = {}) {
  const state = seedState({ me: null, instance: { sourceUrl: SOURCE }, ...(view ? { view } : {}) });
  const token = options.token === undefined ? VIEW_TOKEN : options.token;
  window.location.hash = token ? `#t=${token}` : "";
  const screens: ScreenSocket[] = [];
  const realtime = fakeSockets();
  const createSocket: SocketFactory = (url, protocols) => {
    if (!url.includes("/api/desktop")) return realtime.factory(url);
    const socket = new ScreenSocket(url, protocols);
    screens.push(socket);
    return socket as unknown as ReturnType<SocketFactory>;
  };
  const app = await renderApp(`/v${options.search ?? ""}`, { api: createFakeApi(state), createSocket, strict: true });
  await settle(8);
  return { state, app, screens };
}

const text = () => document.body.textContent ?? "";
const click = async (el: Element) => {
  await act(async () => fireEvent.click(el));
  await settle(6);
};

test("the token after the # is traded once, taken out of the address, and the session is kept in the tab alone", async () => {
  const { state } = await open(viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }));
  // Strict mode mounts twice: the link still opens once.
  expect(calls(state, "views.open")).toHaveLength(1);
  expect(window.location.hash).toBe("");
  expect(window.sessionStorage.getItem("agentes.view")).toBe(`${FAKE_VIEW_SESSION}.${VIEW_TOKEN}`);
  expect(document.cookie).toBe("");
  // The slim bar: the view's name, the workspace's, and when it closes. Nothing leads anywhere else.
  expect(screen().getByRole("heading", { level: 1, name: "Tarefas" })).toBeTruthy();
  expect(text()).toContain("Acme");
  expect(text()).toMatch(/Fecha às \d{1,2}:\d{2}/);
  expect(document.querySelector("nav, .sidebar, .shell")).toBeNull();
  expect(
    [...document.querySelectorAll("a")]
      .map((a) => a.getAttribute("href"))
      .every((href) => href === SOURCE || href?.startsWith("/v")),
  ).toBe(true);
});

test("the board shows each column with its tasks, and a card opens its task", async () => {
  const { state } = await open(viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }));
  const source = screen().getByRole("link", { name: "Código-fonte" });
  expect(source.getAttribute("href")).toBe(SOURCE);
  expect(source.getAttribute("rel")).toContain("noreferrer");
  const columns = [...document.querySelectorAll(".sv-col")].map((c) => c.getAttribute("aria-label"));
  expect(columns).toEqual(["A fazer", "Em andamento", "Waiting on the client", "Feito"]);
  const card = screen().getByText("Fix the sign-in on Safari").closest("a");
  expect(card?.getAttribute("href")).toBe(`/v?task=${TASK.id}`);
  await click(card as Element);
  expect(calls(state, "views.task")).toEqual([[TASK.id]]);
  expect(screen().getByRole("heading", { level: 2, name: "Fix the sign-in on Safari" })).toBeTruthy();
  for (const said of [
    "Em andamento",
    "#131",
    "Sign-in works on Safari 17",
    "The cookie is dropped by Safari's tracking prevention.",
    "safari-console.png",
    "It goes out with the next deploy.",
  ]) {
    expect(text()).toContain(said);
  }
  // Read only: nothing to press but the way back.
  expect(document.querySelectorAll("button, input, textarea")).toHaveLength(0);
  await click(screen().getByRole("link", { name: "Todas as tarefas" }));
  expect(document.querySelectorAll(".sv-col").length).toBeGreaterThan(0);
});

test("a task's own page shows that task, with no way to a board", async () => {
  await open(viewState("task", { view: viewOf("task", { locale: "pt-BR" }) }));
  // Named once, by the bar.
  expect(screen().getByRole("heading", { level: 1, name: "#131 Fix the sign-in on Safari" })).toBeTruthy();
  expect(screen().queryByRole("heading", { level: 2 })).toBeNull();
  expect(text()).toContain("Sign-in works on Safari 17");
  expect(screen().queryByRole("link", { name: "Todas as tarefas" })).toBeNull();
});

test("no link, a link that ran out and one opened before each end on a plain page", async () => {
  await open(undefined, { token: null });
  expect(screen().getByRole("heading", { name: "Este link expirou" })).toBeTruthy();
  cleanup();
  await open(undefined);
  expect(screen().getByRole("heading", { name: "Este link expirou" })).toBeTruthy();
  expect(text()).toContain("Peça um novo na conversa.");
  cleanup();
  await open(viewState("board", { opened: true }));
  expect(screen().getByRole("heading", { name: "Este link já foi aberto" })).toBeTruthy();
});

test("a reload in the same tab goes on with its session, and the same link tapped there again reopens it", async () => {
  const view = viewState("board");
  const first = await open(view);
  expect(calls(first.state, "views.open")).toHaveLength(1);
  cleanup();
  // The address no longer holds the token: the tab's session reads the page.
  const again = await open({ ...view, opened: true }, { token: null });
  expect(calls(again.state, "views.open")).toEqual([]);
  expect(screen().getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
  cleanup();
  const tapped = await open({ ...view, opened: true });
  expect(calls(tapped.state, "views.open")).toHaveLength(1);
  expect(screen().getByRole("heading", { level: 1, name: "Tasks" })).toBeTruthy();
});

test("another link, opened somewhere else, says so instead of showing the page this tab already holds", async () => {
  await open(viewState("board"));
  cleanup();
  const other = "view-token-111111111111111111";
  await open({ ...viewState("task"), token: other, opened: true }, { token: other });
  expect(screen().getByRole("heading", { name: "Este link já foi aberto" })).toBeTruthy();
});

test("a page whose person lost what it shows says it closed, and where to ask for a new link", async () => {
  const { state, app } = await open(
    viewState("board", { view: viewOf("board", { locale: "pt-BR", title: "Tarefas" }) }),
  );
  if (state.view) state.view.ended = true;
  await act(async () => {
    await app.services.queryClient.refetchQueries({ queryKey: ["surface-view", "data"] });
  });
  await settle(6);
  expect(screen().getByRole("heading", { name: "Esta página fechou" })).toBeTruthy();
  expect(text()).toContain("Peça um novo link no Example Chat.");
  expect(document.querySelector(".sv-col")).toBeNull();
});

test("an agent's screen is watched with the page's secret, and Take control swaps in the trackpad", async () => {
  const { state, screens } = await open(viewState("screen", { view: viewOf("screen", { locale: "pt-BR" }) }));
  const [socket] = screens;
  expect(socket?.url).toContain("/api/desktop?");
  expect(socket?.url).toContain("mode=watch");
  expect(socket?.url).not.toContain(FAKE_VIEW_SESSION);
  expect(socket?.protocols).toEqual(["agentes.view", FAKE_VIEW_SESSION]);
  expect(FakeRfb.all.at(-1)?.viewOnly).toBe(true);
  // Watching: no pad, no keys.
  expect(screen().queryByRole("application")).toBeNull();
  await act(async () => FakeRfb.all.at(-1)?.emit("connect"));
  await settle(4);

  await click(screen().getByRole("button", { name: "Assumir o controle" }));
  expect(calls(state, "views.takeover")).toHaveLength(1);
  expect(screens.at(-1)?.url).toContain("mode=control");
  const rfb = FakeRfb.all.at(-1) as FakeRfb;
  expect(rfb.viewOnly).toBe(false);
  await act(async () => rfb.emit("connect"));
  await settle(4);

  const pad = screen().getByRole("application", { name: "Trackpad" });
  expect(text()).toContain("Arraste para mover. Toque para clicar. Segure para arrastar. Dois dedos para rolar.");
  // A tap on the pad is a click where the cursor is: RFB's pointer message, button down then up.
  const before = screens.at(-1)?.sent.length ?? 0;
  await act(async () => {
    fireEvent.pointerDown(pad, { pointerId: 1, clientX: 40, clientY: 40 });
    fireEvent.pointerUp(pad, { pointerId: 1, clientX: 40, clientY: 40 });
  });
  const sent = (screens.at(-1)?.sent.slice(before) ?? []).map((m) => [...(m as Uint8Array)].slice(0, 2));
  expect(sent).toEqual([
    [5, 1],
    [5, 0],
  ]);

  await click(screen().getByRole("button", { name: "Esc" }));
  await click(screen().getByRole("button", { name: "Seta para a esquerda" }));
  const field = screen().getByLabelText("Digitar no computador da Ada") as HTMLInputElement;
  await act(async () => fireEvent.change(field, { target: { value: "oi" } }));
  await act(async () => fireEvent.submit(field.closest("form") as HTMLFormElement));
  await settle(2);
  expect(field.value).toBe("");
  expect(rfb.keys).toEqual(["key Escape", "key ArrowLeft", "typed o", "typed i"]);

  await click(screen().getByRole("button", { name: "Devolver" }));
  expect(calls(state, "views.done")).toHaveLength(1);
  expect(screen().queryByRole("application")).toBeNull();
});

test("control the person holds from the app is only watched here until they take it on the page", async () => {
  const { state, screens } = await open(
    viewState("screen", {
      view: viewOf("screen", { locale: "pt-BR" }),
      screen: screenOf({
        controllerUserId: "u-walter",
        handoff: { screen: "desktop", status: "active", controllerUserId: "u-walter" } as never,
      }),
    }),
  );
  expect(screens.every((s) => s.url.includes("mode=watch"))).toBe(true);
  expect(screen().queryByRole("application")).toBeNull();
  await act(async () => FakeRfb.all.at(-1)?.emit("connect"));
  await settle(4);
  await click(screen().getByRole("button", { name: "Assumir o controle" }));
  expect(calls(state, "views.takeover")).toHaveLength(1);
  expect(screens.at(-1)?.url).toContain("mode=control");
});

test("a screen someone else controls stays hidden, with no way to take it", async () => {
  await open(
    viewState("screen", {
      view: viewOf("screen", { locale: "pt-BR" }),
      screen: screenOf({ controllerUserId: "u-joao" }),
    }),
  );
  expect(text()).toContain("Por privacidade");
  expect(screen().queryByRole("button", { name: "Assumir o controle" })).toBeNull();
});

test("the page's own words exist in each of the 14 languages", async () => {
  const { app } = await open(undefined, { token: null });
  expect(LOCALE_CODES).toHaveLength(14);
  const seen = new Set<string>();
  for (const code of LOCALE_CODES) {
    await showIn(app.services, code);
    const title = screen().getByRole("heading", { level: 1 }).textContent ?? "";
    expect([code, title.includes("surface.view")]).toEqual([code, false]);
    seen.add(title);
  }
  expect(seen.size).toBe(14);
});
