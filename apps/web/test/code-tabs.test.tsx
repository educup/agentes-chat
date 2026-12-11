import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import type { CodeConversation, CodeSession, CodeTerminal, CodeTerminals } from "@agenteschat/client";
import { agentGrammar } from "@agenteschat/client/lib/grammar";
import { act, cleanup, fireEvent, within } from "@testing-library/react";
import { type CodeSessionTabs, overviewTerminalKeep, useSessionTabs } from "@/components/code/layout";
import { SessionTabs } from "@/components/code/SessionTabs";
import { type OpenMenu, setMenuHost } from "@/lib/context-menu";
import { codeSession, codeTerminals, withCodeSessions } from "./code-session-fixture";
import { createFakeApi, ORG_ID, seedState } from "./fake-api";
import { renderPage, screen, settle } from "./render";

/**
 * The session's tab row (ADR 0215 §4, §16, §18): its conversations, then the files, diffs, terminals and captures
 * opened; what doesn't fit under "More"; "+" ("New tab") for another conversation or a terminal, with the session's
 * count of terminals and the list to close one at its cap.
 */

afterEach(() => {
  cleanup();
  mock.restore();
  setMenuHost(null);
  localStorage.clear();
});

const tabsKey = (sessionId: string) => `agentes.code.tabs.u-walter.${sessionId}`;
const media = (id: string, kind: "video" | "screenshot") => ({
  id,
  title: `${id}.${kind === "video" ? "mp4" : "png"}`,
  capture: { kind, phoneId: "p1", device: "Test phone" },
});

const probe = { tabs: null as CodeSessionTabs | null };
const tabsNow = () => probe.tabs as CodeSessionTabs;

function Harness({ session, onNew }: { session: CodeSession; onNew?: () => void }) {
  const tabs = useSessionTabs(session);
  probe.tabs = tabs;
  return <SessionTabs session={session} tabs={tabs} onNewConversation={onNew} />;
}

async function mount(
  o: {
    session?: CodeSession;
    kept?: Record<string, unknown>;
    onNew?: () => void;
    terminals?: () => CodeTerminals;
    /** This person is neither who opened the session nor an admin. */
    member?: boolean;
  } = {},
) {
  const session = o.session ?? codeSession();
  if (o.kept) localStorage.setItem(tabsKey(session.id), JSON.stringify({ v: 1, ...o.kept }));
  const state = seedState();
  if (o.member) {
    const [org] = state.me?.organizations ?? [];
    if (org) org.permissions = ["read"];
  }
  const api = createFakeApi(state);
  const { calls } = withCodeSessions(api, [session], o.terminals);
  const view = await renderPage(<Harness session={session} onNew={o.onNew} />, { api, org: true });
  return { ...view, calls, session, t: view.services.i18n.t };
}

const tabEls = () => [...document.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
const nameOf = (tab: Element) => tab.querySelector(".code-tabs__name")?.textContent ?? "";
const tabNames = () => tabEls().map(nameOf);
const tabNamed = (name: string) => {
  const tab = tabEls().find((x) => nameOf(x) === name);
  if (!tab) throw new Error(`no tab "${name}" in ${JSON.stringify(tabNames())}`);
  return tab;
};
const selected = () =>
  tabEls()
    .filter((x) => x.getAttribute("aria-selected") === "true")
    .map(nameOf);

/** Lays the row out: the tab list `width` wide, each tab 110 wide with 10 between, from its left edge. */
function widths(width: number) {
  const rect = (left: number, w: number) =>
    ({ left, right: left + w, top: 0, bottom: 32, width: w, height: 32, x: left, y: 0, toJSON() {} }) as DOMRect;
  spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    if (this.classList.contains("code-tabs")) return rect(0, width);
    const row = this.parentElement;
    if (row?.classList.contains("code-tabs")) return rect([...row.children].indexOf(this) * 120, 110);
    return rect(0, 0);
  });
}

/** Opens "+" ("New tab") from the keyboard, as its menu reads the terminals. */
async function openAdd(name: string) {
  const trigger = screen().getByRole("button", { name });
  trigger.focus();
  await act(async () => void fireEvent.keyDown(trigger, { key: "Enter" }));
  await settle(6);
  return within(screen().getByRole("menu"));
}

/** A menu's entries: each one's name, the line under it, its hint and whether it is off. */
const entries = (menu: { getAllByRole(role: "menuitem"): HTMLElement[] }) =>
  menu.getAllByRole("menuitem").map((item) => {
    const label = item.querySelector(".ac-menu__label");
    const desc = item.querySelector(".ac-menu__desc")?.textContent ?? null;
    const name = label?.querySelector(":scope > span:not(.ac-menu__desc)")?.textContent ?? label?.textContent ?? "";
    return {
      name,
      description: desc,
      hint: item.querySelector(".ac-menu__hint")?.textContent ?? null,
      disabled: item.hasAttribute("data-disabled"),
    };
  });

const terminal = (over: Partial<CodeTerminal> & Pick<CodeTerminal, "id" | "n">): CodeTerminal => ({
  mine: false,
  keep: null,
  by: null,
  watched: false,
  openedAt: "2026-12-01T10:00:00Z",
  ...over,
});

describe("the row", () => {
  test("its conversations first, by number, the added ones closable, then what was opened, each by its own name", async () => {
    const session = codeSession({
      conversations: [
        { rootId: "m3", n: 3, createdBy: "u-joao", createdAt: "2026-12-01T10:03:00Z", work: "waiting" },
        { rootId: "m-code-root-1", n: 1, createdBy: "u-walter", createdAt: "2026-12-01T09:00:00Z", work: "idle" },
        { rootId: "m2", n: 2, createdBy: "u-walter", createdAt: "2026-12-01T10:02:00Z", work: "working" },
      ],
    });
    const { t } = await mount({
      session,
      kept: {
        open: [":term:k0000001", "src/app/login.ts", ":capture:f1", ":capture:f2"],
        active: "src/app/login.ts",
        names: { k0000001: "2" },
        media: { f1: media("f1", "video"), f2: media("f2", "screenshot") },
      },
    });
    await act(async () => tabsNow().openDiff({ kind: "all" }));
    expect(tabNames()).toEqual([
      t("codeSessions.tabs.talk"),
      t("codeSessions.tabs.conversationN", { n: 2 }),
      t("codeSessions.tabs.conversationN", { n: 3 }),
      t("codeSessions.tabs.terminalN", { n: 2 }),
      "login.ts",
      t("codeSessions.tabs.recording", { phone: "Test phone" }),
      t("codeSessions.tabs.screenshot", { phone: "Test phone" }),
      t("codeSessions.gitTab.all", { base: "main" }),
    ]);
    expect(tabNamed("login.ts").title).toBe("src/app/login.ts");
    // A conversation's work shows on its tab: the spinner while it works, the wait mark while it waits on me.
    const two = tabNamed(t("codeSessions.tabs.conversationN", { n: 2 }));
    expect(two.dataset.work).toBe("working");
    expect(within(two).getByRole("img", { name: t("codeSessions.tabs.working") })).toBeTruthy();
    const three = tabNamed(t("codeSessions.tabs.conversationN", { n: 3 }));
    expect(three.dataset.work).toBe("waiting");
    expect(three.querySelector(".rq-wait")).not.toBeNull();
    expect(three.textContent).toContain(t("codeSessions.state.waiting"));
    expect(tabNamed(t("codeSessions.tabs.talk")).dataset.work).toBeUndefined();
    // What was opened and the added conversations close: an ✕ each, none on the main one.
    const closes = [...document.querySelectorAll(".code-tabs__x")].map((x) => x.getAttribute("aria-label"));
    expect(closes).toHaveLength(7);
    expect(closes[0]).toBe(t("codeSessions.tabs.close", { name: t("codeSessions.tabs.conversationN", { n: 2 }) }));
    expect(closes[3]).toBe(t("codeSessions.tabs.close", { name: "login.ts" }));
    expect(tabNamed(t("codeSessions.tabs.talk")).closest("[data-tab]")?.querySelector(".code-tabs__x")).toBeNull();
  });

  test("an older server's session has one conversation, whose work is the session's", async () => {
    const { t } = await mount({ session: codeSession({ conversations: undefined, work: "working" }) });
    expect(tabNames()).toEqual([t("codeSessions.tabs.talk")]);
    expect(tabNamed(t("codeSessions.tabs.talk")).dataset.work).toBe("working");
  });

  test("a tab on screen that isn't in the row any more gives the main conversation", async () => {
    const { t } = await mount({ kept: { open: [], active: ":talk:m-gone" } });
    expect(tabsNow().active).toBe(":talk:m-gone");
    expect(selected()).toEqual([t("codeSessions.tabs.talk")]);
  });

  test("the tab list holds only tabs: '+' and 'More' sit after it, and no ✕ is in the Tab order", async () => {
    widths(300);
    const { t } = await mount({ kept: { open: ["a.ts", "b.ts", "c.ts"], active: "a.ts" } });
    const list = screen().getByRole("tablist", { name: t("codeSessions.tabs.label") });
    const add = screen().getByRole("button", { name: t("codeSessions.tabs.add") });
    const more = screen().getByRole("button", { name: t("codeSessions.tabs.more") });
    for (const button of [add, more]) {
      expect(list.contains(button)).toBe(false);
      expect(button.closest(".code-tabs__end")).not.toBeNull();
    }
    expect(within(list).queryAllByRole("button")).toEqual([]);
    for (const x of list.querySelectorAll(".code-tabs__x")) expect(x.getAttribute("tabindex")).toBe("-1");
    // Roving: only the tab on screen takes Tab.
    expect(tabEls().map((x) => x.tabIndex)).toEqual([-1, 0, -1, -1]);
  });
});

describe("tabs that don't fit", () => {
  test("are listed under 'More' with their states in words; picking one shows it and brings it into view", async () => {
    widths(300);
    const session = codeSession({
      conversations: [
        { rootId: "m-code-root-1", n: 1, createdBy: null, createdAt: "2026-12-01T09:00:00Z", work: "idle" },
        { rootId: "m2", n: 2, createdBy: null, createdAt: "2026-12-01T10:00:00Z", work: "idle" },
        { rootId: "m3", n: 3, createdBy: null, createdAt: "2026-12-01T10:00:00Z", work: "working" },
        { rootId: "m4", n: 4, createdBy: null, createdAt: "2026-12-01T10:00:00Z", work: "waiting" },
      ],
    });
    const { t } = await mount({ session, kept: { open: ["src/a.ts"], active: ":talk" } });
    await act(async () => tabsNow().setDirty("src/a.ts", true));
    await settle();
    const more = screen().getByRole("button", { name: t("codeSessions.tabs.more") });
    expect(more.closest(".code-tabs__end")?.hasAttribute("data-overflow")).toBe(true);
    more.focus();
    await act(async () => void fireEvent.keyDown(more, { key: "Enter" }));
    await settle(4);
    const list = screen().getByRole("menu");
    expect(list.getAttribute("aria-label")).toBe(t("codeSessions.tabs.moreLabel"));
    const menu = within(list);
    expect(entries(menu).map((e) => [e.name, e.hint])).toEqual([
      [t("codeSessions.tabs.conversationN", { n: 3 }), t("codeSessions.tabs.working")],
      [t("codeSessions.tabs.conversationN", { n: 4 }), t("codeSessions.state.waiting")],
      ["a.ts", t("codeSessions.files.unsaved")],
    ]);
    const brought: (string | undefined)[] = [];
    spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(function (this: HTMLElement) {
      brought.push(this.dataset.tab);
    });
    await act(async () => void fireEvent.click(menu.getAllByRole("menuitem")[2] as HTMLElement));
    await settle(4);
    expect(tabsNow().active).toBe("src/a.ts");
    expect(selected()).toEqual(["a.ts"]);
    expect(brought).toContain("src/a.ts");
  });

  test("no 'More' when every tab fits", async () => {
    widths(2000);
    const { t } = await mount({ kept: { open: ["a.ts", "b.ts"], active: "a.ts" } });
    expect(screen().queryByRole("button", { name: t("codeSessions.tabs.more") })).toBeNull();
    expect(document.querySelector(".code-tabs__end")?.hasAttribute("data-overflow")).toBe(false);
  });
});

describe("the keys", () => {
  test("Left and Right move to the next tab and show it, wrapping; Home and End go to the ends", async () => {
    await mount({ kept: { open: ["a.ts", "b.ts"], active: "a.ts" } });
    const press = async (key: string) => {
      await act(async () => void fireEvent.keyDown(document.activeElement as Element, { key }));
      await settle(2);
    };
    tabNamed("a.ts").focus();
    await press("ArrowRight");
    expect(selected()).toEqual(["b.ts"]);
    expect(nameOf(document.activeElement as Element)).toBe("b.ts");
    expect(tabEls().map((x) => x.tabIndex)).toEqual([-1, -1, 0]);
    await press("ArrowRight");
    expect(selected()).toEqual([nameOf(tabEls()[0] as Element)]);
    await press("ArrowLeft");
    expect(selected()).toEqual(["b.ts"]);
    await press("Home");
    expect(tabsNow().active).toBe(":talk");
    await press("End");
    expect(tabsNow().active).toBe("b.ts");
    expect(document.activeElement).toBe(tabNamed("b.ts"));
  });

  test("Delete and Backspace close a tab, and the keys go to the one on screen after it; a conversation stays", async () => {
    await mount({ kept: { open: ["a.ts", "b.ts", "c.ts"], active: "b.ts" } });
    tabNamed("b.ts").focus();
    await act(async () => void fireEvent.keyDown(tabNamed("b.ts"), { key: "Delete" }));
    await settle(3);
    expect(tabsNow().open).toEqual(["a.ts", "c.ts"]);
    expect(tabsNow().active).toBe("c.ts");
    expect(document.activeElement).toBe(tabNamed("c.ts"));
    await act(async () => void fireEvent.keyDown(tabNamed("c.ts"), { key: "Backspace" }));
    await settle(3);
    expect(tabsNow().open).toEqual(["a.ts"]);
    expect(tabsNow().active).toBe("a.ts");
    const talk = tabEls()[0] as HTMLButtonElement;
    await act(async () => void fireEvent.keyDown(talk, { key: "Delete" }));
    expect(tabEls()).toHaveLength(2);
  });

  test("a file not saved asks before it closes, in its own bar", async () => {
    await mount({ kept: { open: ["a.ts", "b.ts"], active: "b.ts" } });
    await act(async () => tabsNow().setDirty("a.ts", true));
    await act(async () => void fireEvent.keyDown(tabNamed("a.ts"), { key: "Delete" }));
    await settle(2);
    expect(tabsNow().open).toEqual(["a.ts", "b.ts"]);
    expect(tabsNow().asking).toBe("a.ts");
    expect(tabsNow().active).toBe("a.ts");
    expect(tabNamed("a.ts").querySelector(".code-tabs__dot")).not.toBeNull();
  });

  test("Shift+F10 opens a tab's menu with Close; the main conversation's only renames it", async () => {
    let opened: OpenMenu | null = null;
    setMenuHost((menu) => {
      opened = menu;
    });
    const { t } = await mount({ kept: { open: ["src/a.ts"], active: "src/a.ts" } });
    await act(async () => void fireEvent.keyDown(tabEls()[0] as Element, { key: "F10", shiftKey: true }));
    const main = opened as OpenMenu | null;
    expect(main?.entries.map((e) => ("label" in e ? e.label : e.kind))).toEqual([t("codeSessions.tabs.rename")]);
    opened = null;
    await act(async () => void fireEvent.keyDown(tabNamed("a.ts"), { key: "F10", shiftKey: true }));
    const menu = opened as OpenMenu | null;
    const close = menu?.entries.find((e) => e.kind === "item");
    expect(close && "label" in close ? close.label : null).toBe(t("codeSessions.tabs.close", { name: "a.ts" }));
    await act(async () => close && "run" in close && close.run());
    expect(tabsNow().open).toEqual([]);
  });
});

describe("a conversation's name, closing it", () => {
  const conversation = (rootId: string, n: number, over: Partial<CodeConversation> = {}): CodeConversation => ({
    rootId,
    n,
    createdBy: "u-walter",
    createdAt: `2026-12-01T10:0${n}:00Z`,
    work: "idle",
    ...over,
  });

  test("named by its title, else its first message; a double click or F2 names it in place, Escape gives it up", async () => {
    const session = codeSession({
      conversations: [
        conversation("m-code-root-1", 1, { firstLine: "Fix the login" }),
        conversation("m2", 2, { title: "Colors", firstLine: "Make it blue" }),
        conversation("m3", 3),
      ],
    });
    const { t, calls } = await mount({ session });
    expect(tabNames()).toEqual(["Fix the login", "Colors", t("codeSessions.tabs.conversationN", { n: 3 })]);

    await act(async () => void fireEvent.doubleClick(tabNamed("Colors")));
    const field = screen().getByRole("textbox", { name: t("codeSessions.tabs.nameLabel") }) as HTMLInputElement;
    expect(field.value).toBe("Colors");
    expect(document.activeElement).toBe(field);
    await act(async () => void fireEvent.change(field, { target: { value: "Login colors" } }));
    await act(async () => void fireEvent.keyDown(field, { key: "Enter" }));
    await settle(3);
    expect(calls.filter((c) => c.method === "renameConversation").map((c) => c.args)).toEqual([
      [ORG_ID, session.id, "m2", "Login colors"],
    ]);
    expect(screen().queryByRole("textbox")).toBeNull();
    // Kept with Enter: the keys are back on its tab (named again once the session is read again).
    expect(document.activeElement).toBe(tabNamed("Colors"));

    // F2 on the main one; Escape leaves its name as it was, and the keys go back to its tab.
    tabNamed("Fix the login").focus();
    await act(async () => void fireEvent.keyDown(tabNamed("Fix the login"), { key: "F2" }));
    const again = screen().getByRole("textbox", { name: t("codeSessions.tabs.nameLabel") });
    await act(async () => void fireEvent.change(again, { target: { value: "Something else" } }));
    await act(async () => void fireEvent.keyDown(again, { key: "Escape" }));
    expect(screen().queryByRole("textbox")).toBeNull();
    expect(document.activeElement).toBe(tabNamed("Fix the login"));
    expect(calls.filter((c) => c.method === "renameConversation")).toHaveLength(1);
  });

  test("an added one closes from its ✕; one at work asks first, at the ✕; the closed ones open again from '+'", async () => {
    let opened: OpenMenu | null = null;
    setMenuHost((menu) => {
      opened = menu;
    });
    const session = codeSession({
      conversations: [
        conversation("m-code-root-1", 1),
        conversation("m2", 2, { title: "Colors" }),
        conversation("m3", 3, { title: "Tests", work: "working" }),
        conversation("m4", 4, { title: "Old idea", closed: true }),
      ],
    });
    const { t, calls } = await mount({ session, onNew: () => {} });
    expect(tabNames()).toEqual([t("codeSessions.tabs.talk"), "Colors", "Tests"]);
    // The ✕ is the mouse's (out of the Tab order and hidden from screen readers): found by its label.
    const xOf = (name: string) => {
      const x = document.querySelector<HTMLElement>(
        `.code-tabs__x[aria-label="${t("codeSessions.tabs.close", { name })}"]`,
      );
      if (!x) throw new Error(`no ✕ for ${name}`);
      return x;
    };
    const closes = () => calls.filter((c) => c.method === "closeConversation").map((c) => c.args);

    await act(async () => void fireEvent.click(xOf("Colors")));
    await settle(3);
    expect(closes()).toEqual([[ORG_ID, session.id, "m2", false]]);
    expect(opened).toBeNull();

    // At work there: nothing closes until the person says to stop it.
    await act(async () => void fireEvent.click(xOf("Tests")));
    expect(closes()).toHaveLength(1);
    const menu = opened as OpenMenu | null;
    expect(menu?.entries.map((e) => ("label" in e ? e.label : e.kind))).toEqual([
      t("codeSessions.tabs.closeWorking", agentGrammar("Ada")),
      t("codeSessions.tabs.stopAndClose"),
    ]);
    const stop = menu?.entries.find((e) => e.kind === "item");
    await act(async () => stop && "run" in stop && stop.run());
    await settle(3);
    expect(closes()).toEqual([
      [ORG_ID, session.id, "m2", false],
      [ORG_ID, session.id, "m3", true],
    ]);

    const add = await openAdd(t("codeSessions.tabs.add"));
    expect(add.getByText(t("codeSessions.tabs.closedTalks"))).toBeTruthy();
    await act(async () => void fireEvent.click(add.getByRole("menuitem", { name: "Old idea" })));
    await settle(3);
    expect(calls.filter((c) => c.method === "reopenConversation").map((c) => c.args)).toEqual([
      [ORG_ID, session.id, "m4"],
    ]);
    expect(tabsNow().active).toBe(":talk:m4");
  });
});

describe("'+': another conversation", () => {
  test("is there with its hint, off while the worktree is prepared, and absent from an older server", async () => {
    const onNew = mock(() => {});
    const first = await mount({ onNew });
    let menu = await openAdd(first.t("codeSessions.tabs.add"));
    expect(entries(menu)[0]).toEqual({
      name: first.t("codeSessions.tabs.newConversation"),
      description: first.t("codeSessions.tabs.newConversationHint"),
      hint: null,
      disabled: false,
    });
    await act(async () => void fireEvent.click(menu.getAllByRole("menuitem")[0] as HTMLElement));
    expect(onNew).toHaveBeenCalledTimes(1);
    cleanup();
    const preparing = codeSession({ worktree: { state: "preparing", error: null, errorCode: null } });
    const second = await mount({ session: preparing, onNew });
    menu = await openAdd(second.t("codeSessions.tabs.add"));
    expect(entries(menu).map((e) => e.disabled)).toEqual([true, true]);
    cleanup();
    const third = await mount({});
    menu = await openAdd(third.t("codeSessions.tabs.add"));
    expect(entries(menu).map((e) => e.name)).toEqual([third.t("codeTerminal.label")]);
  });
});

describe("'+': a terminal", () => {
  test("counts the session's terminals, read each time the menu opens, and opens one in a tab", async () => {
    let open = 2;
    const { t, calls } = await mount({ terminals: () => codeTerminals({ open }) });
    expect(calls.filter((c) => c.method === "terminals")).toHaveLength(0);
    let menu = await openAdd(t("codeSessions.tabs.add"));
    expect(entries(menu)).toEqual([
      {
        name: t("codeSessions.tabs.terminalCount", { open: 2, max: 3 }),
        description: null,
        hint: null,
        disabled: false,
      },
    ]);
    expect(t("codeSessions.tabs.terminalCount", { open: 2, max: 3 })).not.toBe(t("codeTerminal.label"));
    await act(async () => void fireEvent.click(menu.getAllByRole("menuitem")[0] as HTMLElement));
    await settle(3);
    expect(tabsNow().open).toHaveLength(1);
    expect(tabsNow().active).toBe(tabsNow().open[0] as string);
    expect(selected()).toEqual([t("codeSessions.tabs.terminalN", { n: 1 })]);
    open = 3;
    menu = await openAdd(t("codeSessions.tabs.add"));
    expect(entries(menu)[0]?.name).toBe(t("codeSessions.tabs.terminalCount", { open: 3, max: 3 }));
    expect(calls.filter((c) => c.method === "terminals").length).toBeGreaterThanOrEqual(2);
  });

  test("at the session's cap it is off, and lists the open terminals to close: who opened each, and if a window shows it", async () => {
    const session = codeSession();
    const list = codeTerminals({
      open: 3,
      terminals: [
        terminal({
          id: "t1",
          n: 1,
          mine: true,
          keep: overviewTerminalKeep(session.id),
          by: { id: "u-walter", name: "Walter" },
        }),
        terminal({
          id: "t2",
          n: 2,
          mine: true,
          keep: "k0000002",
          by: { id: "u-walter", name: "Walter" },
          watched: true,
        }),
        terminal({ id: "t3", n: 3, by: { id: "u-joao", name: "João" } }),
        terminal({ id: "t4", n: 4 }),
      ],
    });
    const { t, calls } = await mount({
      session,
      terminals: () => list,
      kept: { open: [":term:k0000002"], active: ":talk", names: { k0000002: "7" }, terminalOpen: true },
    });
    // Before the list was read, the tab has the number this browser gave it.
    expect(tabNames()[1]).toBe(t("codeSessions.tabs.terminalN", { n: 7 }));
    const menu = await openAdd(t("codeSessions.tabs.add"));
    const name = (n: number) => t("codeSessions.tabs.terminalN", { n });
    expect(entries(menu)).toEqual([
      {
        name: t("codeSessions.tabs.terminalCount", { open: 3, max: 3 }),
        description: null,
        hint: null,
        disabled: true,
      },
      {
        name: t("codeSessions.tabs.close", { name: t("codeSessions.tabs.inOverview", { name: name(1) }) }),
        description: t("codeSessions.terminals.yours"),
        hint: null,
        disabled: false,
      },
      {
        name: t("codeSessions.tabs.close", { name: name(2) }),
        description: `${t("codeSessions.terminals.yours")} · ${t("codeSessions.terminals.watched")}`,
        hint: null,
        disabled: false,
      },
      {
        name: t("codeSessions.tabs.close", { name: name(3) }),
        description: t("codeSessions.terminals.by", { name: "João" }),
        hint: null,
        disabled: false,
      },
      {
        name: t("codeSessions.tabs.close", { name: name(4) }),
        description: t("codeSessions.terminals.someone"),
        hint: null,
        disabled: false,
      },
    ]);
    expect(menu.getByText(t("codeSessions.tabs.terminalsFull", { max: 3 }))).toBeTruthy();
    // Once read, the tab takes the computer's number for it.
    expect(tabNames()[1]).toBe(name(2));
    // Closing my own: the computer ends it, and its tab here closes with it.
    await act(async () => void fireEvent.click(menu.getAllByRole("menuitem")[2] as HTMLElement));
    await settle(4);
    expect(calls.filter((c) => c.method === "endTerminal").map((c) => c.args)).toEqual([[ORG_ID, session.id, "t2"]]);
    expect(tabsNow().open).toEqual([]);
    // The overview's own shell: ended, and the Terminal section folds away.
    const again = await openAdd(t("codeSessions.tabs.add"));
    await act(async () => void fireEvent.click(again.getAllByRole("menuitem")[1] as HTMLElement));
    await settle(4);
    expect(calls.filter((c) => c.method === "endTerminal").map((c) => c.args[2])).toEqual(["t2", "t1"]);
    expect(tabsNow().terminalOpen).toBe(false);
  });

  test("other people's terminals are off for anyone but who opened the session and admins", async () => {
    const list = codeTerminals({
      open: 3,
      terminals: [
        terminal({ id: "t1", n: 1, mine: true, keep: "k0000001" }),
        terminal({ id: "t2", n: 2, by: { id: "u-joao", name: "João" } }),
        terminal({ id: "t3", n: 3 }),
      ],
    });
    const { t } = await mount({ session: codeSession({ createdBy: "u-joao" }), member: true, terminals: () => list });
    const menu = await openAdd(t("codeSessions.tabs.add"));
    expect(entries(menu).map((e) => e.disabled)).toEqual([true, false, true, true]);
  });

  test("at the computer's own cap it is off and says so; a computer that doesn't count says a plain Terminal", async () => {
    const full = await mount({ terminals: () => codeTerminals({ open: 1, computer: { open: 10, max: 10 } }) });
    let menu = await openAdd(full.t("codeSessions.tabs.add"));
    expect(entries(menu).map((e) => [e.name, e.disabled])).toEqual([
      [full.t("codeSessions.tabs.terminalCount", { open: 1, max: 3 }), true],
    ]);
    expect(menu.getByText(full.t("codeSessions.tabs.computerFull", { max: 10 }))).toBeTruthy();
    cleanup();
    const older = await mount({ terminals: () => codeTerminals({ supported: false, open: 0, max: 0 }) });
    menu = await openAdd(older.t("codeSessions.tabs.add"));
    expect(entries(menu).map((e) => [e.name, e.disabled])).toEqual([[older.t("codeTerminal.label"), false]]);
  });
});
