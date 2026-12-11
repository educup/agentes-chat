import { describe, expect, test } from "bun:test";
import type { Message } from "@agenteschat/client";
import {
  aroundLanded,
  latestKept,
  latestOnly,
  latestReplaced,
  latestStartOf,
  mergeTimeline,
  NO_OLDER,
  newerLanded,
  type Older,
  olderBefore,
  olderLanded,
  olderView,
} from "../../src/features/chat/logic";

/** `MESSAGES_PAGE` and the seek's page (`SEEK_PAGE`). */
const PAGE = 100;
const AROUND = 200;

const far = (i: number) =>
  ({
    id: `far-${i}`,
    channelId: "c1",
    threadId: null,
    author: { type: "person", id: "u1" },
    body: `message ${i}`,
    mentionedAgentIds: [],
    agentRunId: null,
    createdAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
  }) as Message;

/** The server's conversation, far-0 onward, and its reads as `api.chat.messages` answers them. */
class Server {
  all: Message[];
  constructor(count: number) {
    this.all = Array.from({ length: count }, (_, i) => far(i));
  }
  add(count: number) {
    const added = Array.from({ length: count }, (_, i) => far(this.all.length + i));
    this.all.push(...added);
    return added;
  }
  latest = () => this.all.slice(-PAGE);
  copy = (from: number, to: number) => this.all.slice(from, to + 1);
  before(at: string) {
    const end = this.all.findIndex((m) => m.createdAt >= at);
    const i = end < 0 ? this.all.length : end;
    return this.all.slice(Math.max(0, i - PAGE), i);
  }
  after(at: string) {
    const i = this.all.findIndex((m) => m.createdAt > at);
    return i < 0 ? [] : this.all.slice(i, i + PAGE);
  }
  around(id: string) {
    const start = Math.max(0, this.all.findIndex((m) => m.id === id) - AROUND / 2);
    return this.all.slice(start, start + AROUND);
  }
}

/**
 * One conversation as `useChatData` and the seek of `useConversationActions` run it: the rows besides the latest page
 * (`Older`), the latest page (`top.data`, `refreshing` while it is read again, each new one passed through
 * `latestReplaced`), and each read landing later with what the render that asked for it held.
 */
class Conversation {
  older: Older = NO_OLDER;
  landed: string[] = [];
  missing: string[] = [];
  private seek: string | null = null;
  private around: { id: string; done: boolean } | null = null;
  private aroundRead: (() => void) | null = null;

  constructor(
    private server: Server,
    public top: Message[] | undefined,
    public refreshing = false,
  ) {
    this.render();
  }

  private view = () => olderView(this.older, latestStartOf(this.top));
  get gap() {
    return this.view().gap;
  }
  list() {
    const { gap, above } = this.view();
    return mergeTimeline(gap ? above : [...above, ...(this.top ?? [])], []);
  }
  /** `before`: where `fetchOlder` reads from; none is `atStart`. */
  private before = () => olderBefore(this.older, this.view().above, this.top, PAGE);
  get atStart() {
    return this.before() === undefined;
  }
  private setTop(top: Message[]) {
    this.older = latestReplaced(this.older, this.top, top);
    this.top = top;
  }

  /** Opened at a message (`?m=`, a pin, a quote). */
  open(id: string) {
    this.seek = id;
    this.render();
  }
  /** The page around it comes back. */
  aroundLands() {
    this.aroundRead?.();
    this.aroundRead = null;
    this.render();
  }
  /** The latest page starts being read again (a saved copy shows, a whole read after a while). */
  refetch() {
    this.refreshing = true;
    this.render();
  }
  /** It comes back. */
  latestLands() {
    this.setTop(this.server.latest());
    this.refreshing = false;
    this.render();
  }
  /** Live messages, added to the latest page. */
  live(messages: Message[]) {
    this.setTop(mergeTimeline([...(this.top ?? []), ...messages], []));
    this.render();
  }

  /** `fetchOlder`: the read it asks for, to land when the test says; null when it asks for none. */
  scrollUp(): (() => void) | null {
    const before = this.before();
    if (before === undefined || !this.top) return null;
    const page = this.server.before(before);
    const ask = { epoch: this.older.epoch, latest: this.top };
    return () => {
      this.older = olderLanded(this.older, page, ask, page.length < PAGE);
      this.render();
    };
  }
  /** `loadNewer` (only while apart). */
  scrollDown(): (() => void) | null {
    const newest = this.older.rows.at(-1);
    if (!this.gap || !newest) return null;
    const page = this.server.after(newest.createdAt);
    const ask = { epoch: this.older.epoch, latest: this.top };
    return () => {
      this.older = newerLanded(this.older, page, ask);
      this.render();
    };
  }
  /** `toEnd` (the round button). */
  roundButton() {
    if (this.gap) this.older = latestOnly(this.older);
    this.render();
  }

  /** What runs after each render: the seek. */
  private render() {
    this.seekStep();
  }
  private seekStep() {
    const seek = this.seek;
    if (!seek || !this.top) return;
    if (this.list().some((m) => m.id === seek)) {
      this.seek = null;
      if (this.refreshing) this.older = latestKept(this.older, this.top);
      this.landed.push(seek);
      return;
    }
    if (this.around?.id === seek) {
      if (this.around.done && !this.refreshing) {
        this.seek = null;
        this.missing.push(seek);
      }
      return;
    }
    this.around = { id: seek, done: false };
    const page = this.server.around(seek);
    const latest = this.top;
    this.aroundRead = () => {
      this.older = aroundLanded(this.older, page, latest);
      this.around = { id: seek, done: true };
    };
  }
}

const num = (m: Message) => Number(m.id.slice("far-".length));
/** The list as "far-a..far-b", or every run of it when it has a hole. */
const span = (c: Conversation) => {
  const runs: string[] = [];
  let first: number | null = null;
  let prev: number | null = null;
  for (const n of c.list().map(num)) {
    if (prev !== null && n !== prev + 1) runs.push(`far-${first}..far-${prev}`);
    if (prev === null || n !== prev + 1) first = n;
    prev = n;
  }
  if (prev !== null) runs.push(`far-${first}..far-${prev}`);
  return runs.join(" | ");
};
const land = (read: (() => void) | null) => {
  expect(read).not.toBeNull();
  read?.();
};

describe("going to a message while an old saved copy shows and is read again", () => {
  test("the copy holds it: it lands, and stays apart when the server's page starts after it", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.copy(200, 249), true);
    c.open("far-230");
    expect(c.landed).toEqual(["far-230"]);
    c.latestLands();
    expect(span(c)).toBe("far-200..far-249");
    expect(c.gap).toBe(true);
    land(c.scrollDown());
    expect(span(c)).toBe("far-200..far-399");
    expect(c.gap).toBe(false);
  });

  for (const order of ["page around it first", "server's page first"]) {
    test(`it is just before the copy (${order}): the page around it is kept whole, no hole`, () => {
      const server = new Server(400);
      const c = new Conversation(server, server.copy(200, 249), true);
      c.open("far-180");
      if (order === "page around it first") {
        c.aroundLands();
        expect(span(c)).toBe("far-80..far-249");
        c.latestLands();
      } else {
        c.latestLands();
        c.aroundLands();
      }
      expect(c.landed).toEqual(["far-180"]);
      expect(span(c)).toBe("far-80..far-279");
      expect(c.gap).toBe(true);
      land(c.scrollDown());
      expect(span(c)).toBe("far-80..far-399");
      expect(c.gap).toBe(false);
    });

    test(`it is just past the copy's end (${order}): it lands once the server's page is in`, () => {
      const server = new Server(400);
      const c = new Conversation(server, server.copy(200, 249), true);
      c.open("far-260");
      if (order === "page around it first") {
        c.aroundLands();
        expect(c.landed).toEqual([]);
        c.latestLands();
      } else {
        c.latestLands();
        c.aroundLands();
      }
      expect(c.missing).toEqual([]);
      expect(c.landed).toEqual(["far-260"]);
      expect(span(c)).toBe("far-160..far-399");
      expect(c.gap).toBe(false);
    });
  }

  test("a fresh copy that holds it: it lands and the server's page joins it", () => {
    const server = new Server(300);
    const c = new Conversation(server, server.copy(250, 299), true);
    server.add(10);
    c.open("far-280");
    c.latestLands();
    expect(c.landed).toEqual(["far-280"]);
    expect(span(c)).toBe("far-210..far-309");
    expect(c.gap).toBe(false);
  });

  for (const order of ["page around it first", "server's page first"]) {
    test(`one of the newest, more than a page past an old page (${order}): the old page doesn't join, no hole`, () => {
      const server = new Server(400);
      const c = new Conversation(server, server.copy(300, 399), true);
      server.add(150);
      c.open("far-549");
      if (order === "page around it first") {
        c.aroundLands();
        c.latestLands();
      } else {
        c.latestLands();
        expect(span(c)).toBe("far-450..far-549");
        c.aroundLands();
      }
      expect(c.landed).toEqual(["far-549"]);
      expect(span(c)).toBe("far-449..far-549");
      expect(c.gap).toBe(false);
    });
  }
});

describe("older pages when the latest page is read whole again", () => {
  test("it starts later than the one they were read under: the messages between stay, no hole", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    land(c.scrollUp());
    expect(span(c)).toBe("far-200..far-399");
    c.live(server.add(10));
    server.add(20);
    c.refetch();
    c.latestLands();
    expect(span(c)).toBe("far-200..far-429");
    expect(c.gap).toBe(false);
  });

  test("it starts after everything they hold (150 came meanwhile): apart, and scrolling down joins it", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    land(c.scrollUp());
    server.add(150);
    c.refetch();
    c.latestLands();
    expect(span(c)).toBe("far-200..far-399");
    expect(c.gap).toBe(true);
    land(c.scrollDown());
    expect(span(c)).toBe("far-200..far-549");
    expect(c.gap).toBe(false);
  });

  test("more than a page came while shown (a long message reads it whole): one list to the newest, each time", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    land(c.scrollUp());
    c.live(server.add(120));
    c.refetch();
    c.latestLands();
    expect(span(c)).toBe("far-200..far-519");
    expect(c.gap).toBe(false);
    c.live(server.add(60));
    c.refetch();
    c.latestLands();
    expect(span(c)).toBe("far-200..far-579");
    expect(c.gap).toBe(false);
  });

  test("the page around a message on its way while it is read whole from later on: they join, no hole", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    c.open("far-250");
    c.live(server.add(60));
    c.refetch();
    c.latestLands();
    c.aroundLands();
    expect(c.landed).toEqual(["far-250"]);
    expect(span(c)).toBe("far-150..far-459");
    expect(c.gap).toBe(false);
  });

  test("an older page on its way while it is read whole from later on: they join, no hole", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    const read = c.scrollUp();
    server.add(30);
    c.refetch();
    c.latestLands();
    land(read);
    expect(span(c)).toBe("far-200..far-429");
    expect(c.gap).toBe(false);
  });

  test("a newer page on its way while it is read whole from later on: they join, no hole", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    c.open("far-150");
    c.aroundLands();
    const read = c.scrollDown();
    server.add(60);
    c.refetch();
    c.latestLands();
    expect(span(c)).toBe("far-50..far-249");
    land(read);
    expect(span(c)).toBe("far-50..far-459");
    expect(c.gap).toBe(false);
  });
});

describe("a page on its way when the rows it was asked for are replaced", () => {
  for (const kind of ["an older", "a newer"]) {
    test(`${kind} page landing after the round button: dropped, the latest page alone, no hole`, () => {
      const server = new Server(600);
      const c = new Conversation(server, server.latest());
      c.open("far-150");
      c.aroundLands();
      expect(span(c)).toBe("far-50..far-249");
      expect(c.gap).toBe(true);
      const read = kind === "an older" ? c.scrollUp() : c.scrollDown();
      c.roundButton();
      expect(span(c)).toBe("far-500..far-599");
      land(read);
      expect(span(c)).toBe("far-500..far-599");
      expect(c.gap).toBe(false);
    });
  }

  test("an older page landing after the page around a message far back: dropped, no hole", () => {
    const server = new Server(1000);
    const c = new Conversation(server, server.latest());
    const read = c.scrollUp();
    c.open("far-30");
    c.aroundLands();
    expect(span(c)).toBe("far-0..far-199");
    land(read);
    expect(span(c)).toBe("far-0..far-199");
    expect(c.gap).toBe(true);
  });
});

describe("the conversation's start", () => {
  test("under the page around a message, the copy's short page is not the start", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.copy(350, 399), true);
    c.open("far-250");
    c.aroundLands();
    expect(c.landed).toEqual(["far-250"]);
    expect(c.gap).toBe(true);
    expect(c.atStart).toBe(false);
    land(c.scrollUp());
    expect(span(c)).toBe("far-50..far-349");
    c.latestLands();
    expect(span(c)).toBe("far-50..far-399");
    land(c.scrollUp());
    expect(span(c)).toBe("far-0..far-399");
    expect(c.atStart).toBe(true);
  });

  test("a saved copy's short page is never taken for the start: a scroll up waits for the server's page", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.copy(350, 399), true);
    expect(c.scrollUp()).toBeNull();
    c.latestLands();
    expect(c.atStart).toBe(false);
    land(c.scrollUp());
    expect(span(c)).toBe("far-200..far-399");
  });

  test("opened at the end, up to the first message: one list, then nothing more to read", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    for (let i = 0; i < 3; i++) land(c.scrollUp());
    expect(span(c)).toBe("far-0..far-399");
    land(c.scrollUp());
    expect(c.atStart).toBe(true);
    expect(c.scrollUp()).toBeNull();
  });

  test("the page around a message that meets the latest page: one list", () => {
    const server = new Server(400);
    const c = new Conversation(server, server.latest());
    c.open("far-280");
    c.aroundLands();
    expect(c.landed).toEqual(["far-280"]);
    expect(span(c)).toBe("far-180..far-399");
    expect(c.gap).toBe(false);
  });
});
