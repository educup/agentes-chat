import type { Message } from "@agenteschat/client";
import { foldTalk, TALK_LINE_CHARS, talksToAgent } from "@agenteschat/client/lib/agent-talk";
import type { MentionFind } from "@agenteschat/client/lib/directory";
import { mentionsReader } from "@agenteschat/client/lib/everyone";
import { workAnchorBody } from "@agenteschat/client/lib/long-work";
import { hasWideBlock } from "@agenteschat/client/lib/markdown";
import { serverBody } from "@agenteschat/client/lib/message-body";
import { isStandInLine } from "@agenteschat/client/lib/no-ai";
import { reminderBody } from "@agenteschat/client/lib/routines";
import { listedText } from "@agenteschat/client/lib/voice";
import { splitCanceled } from "@agenteschat/client/lib/work";
import type { TFunction } from "i18next";
import { blocksOf, hidesBody, mentionedAgentIn } from "./logic";

/**
 * A message's words as its row shows them, worked out once per message and kept with it (by the message itself: a
 * message changed is another object, worked out again) for as long as what they depend on stays the same: the reader's
 * words and language, whether the workspace names its computers, the directory, my handle. The list mounts a row each
 * time it scrolls into view, and each mount worked them all out again: the server's words in the reader's language,
 * whether a table or code needs the conversation's width (a parse of the whole text), the fold of a long message
 * between agents, whether it mentions me. The rows of a page are worked out ahead, while the conversation is idle
 * (`prepareRows`), so a row reached by a scroll finds them ready, its text's blocks too (`blocksOf`).
 */
interface RowWords {
  /** What the server wrote, said in the reader's language, a stopped reply's note dropped. */
  said: string;
  /** The words the row shows (`said`): none for the right hand's stand-in line, a long work's anchor once it is over. */
  body: string;
}

/** What a row's words were worked out with: when one changes, they are worked out again. */
interface WordsKept {
  t: TFunction;
  language: string;
  names: boolean;
  words: RowWords;
  /** A table or code in its words (`hasWideBlock`), once asked. */
  wide?: boolean;
  /** Its fold as a long message to another agent, with the directory it was worked out with. */
  talk?: { find: object; value: ReturnType<typeof foldTalk> | null };
  /** Whether it mentions me, with the handle it was worked out with. */
  mentions?: { handle: string | null; by?: unknown; value: boolean };
}

const kept = new WeakMap<Message, WordsKept>();

function keptFor(m: Message, t: TFunction, language: string, names: boolean): WordsKept {
  const found = kept.get(m);
  if (found && found.t === t && found.language === language && found.names === names) return found;
  const meta = m.meta;
  // What the server wrote itself is said in the person's language; a stopped reply drops the server's note. Where a
  // task ran is said only where the workspace has more than one computer.
  const said = hidesBody(m)
    ? ""
    : reminderBody(splitCanceled(serverBody(t, listedText(m.body, meta), meta, language, names), meta).body, meta);
  // A long work's anchor once it's over: no promise left, and dimmed (its line says how it ended). The right hand's
  // stand-in line is its pill's sentence (`NoAiCard`): no text above it too.
  const body = isStandInLine(meta) ? "" : m.longWork ? workAnchorBody(said, m.longWork) : said;
  const made: WordsKept = { t, language, names, words: { said, body } };
  kept.set(m, made);
  return made;
}

/** The words a message's row shows (`RowWords`), kept with the message. */
export function rowWordsOf(m: Message, t: TFunction, language: string, names: boolean): RowWords {
  return keptFor(m, t, language, names).words;
}

/** Whether a row's words hold a table or code (`hasWideBlock`), worked out once for them. */
export function rowWideOf(m: Message, t: TFunction, language: string, names: boolean): boolean {
  const entry = keptFor(m, t, language, names);
  entry.wide ??= Boolean(entry.words.body) && hasWideBlock(entry.words.body);
  return entry.wide;
}

/**
 * A long message from one agent to another (ADR 0034) folded to its first paragraph (`foldTalk`), or null: worked out
 * once per directory. `folds`: whether this row folds at all (an agent's message, not on its thread's screen, not read
 * only, not on its way).
 */
export function rowTalkOf(
  m: Message,
  t: TFunction,
  language: string,
  names: boolean,
  /** The directory's one resolver input (`mentionFind`): its fold reads each @ as its chip does. */
  find: RowMentionFind,
): ReturnType<typeof foldTalk> | null {
  const entry = keptFor(m, t, language, names);
  if (entry.talk?.find === find) return entry.talk.value;
  const value = talksToAgent(m, (handle) => mentionedAgentIn(handle, m.mentionedAgentIds, find)?.id)
    ? foldTalk(entry.words.body, TALK_LINE_CHARS.phone)
    : null;
  entry.talk = { find, value };
  return value;
}

/** The directory's resolver input (`Directory.mentionFind`), as a row reads it. */
type RowMentionFind = MentionFind<
  { id: string; handle: string; previousHandles?: string[]; cededHandles?: string[]; scope?: string; former?: unknown },
  { userId: string; joinedAt?: string }
>;

/** Whether someone else's message mentions me (`mentionsReader`), worked out once per handle. */
export function rowMentionsMe(
  m: Message,
  t: TFunction,
  language: string,
  names: boolean,
  myHandle: string | null,
  /** The directory's one resolver input (`mentionFind`): its row reads each @ as its chip does (ADR 0283 §3). */
  find?: RowMentionFind,
  /** The reader: where the message's stored people decide, they must be among them. */
  meId?: string | null,
) {
  const entry = keptFor(m, t, language, names);
  if (entry.mentions?.handle === myHandle && entry.mentions.by === find) return entry.mentions.value;
  const value = mentionsReader(
    {
      body: entry.words.body,
      meta: m.meta,
      mentionedAgentIds: m.mentionedAgentIds,
      mentionedUserIds: m.mentionedUserIds,
      createdAt: m.createdAt,
    },
    myHandle,
    find,
    meId,
  );
  entry.mentions = { handle: myHandle, by: find, value };
  return value;
}

/** What `prepareRows` works out a row with: the same as the row itself reads. */
export interface RowReads {
  t: TFunction;
  language: string;
  names: boolean;
  myHandle: string | null;
}

/** How long one idle slice of `prepareRows` works before it gives the thread back (ms). */
const SLICE_MS = 6;

/**
 * Works out the words of `messages` ahead (`rowWordsOf`, `rowWideOf`, whether they mention me, their text's blocks), a
 * few at a time from `whenIdle` slices, newest first (the rows a scroll up reaches first). Returns what stops it.
 */
export function prepareRows(
  messages: readonly Message[],
  reads: RowReads,
  whenIdle: (run: () => void) => () => void,
): () => void {
  const now = () => (globalThis.performance as unknown as { now(): number }).now();
  let at = messages.length - 1;
  let cancel: (() => void) | null = null;
  const slice = () => {
    const until = now() + SLICE_MS;
    while (at >= 0 && now() < until) {
      const m = messages[at--];
      if (!m) continue;
      try {
        const { body } = rowWordsOf(m, reads.t, reads.language, reads.names);
        rowWideOf(m, reads.t, reads.language, reads.names);
        rowMentionsMe(m, reads.t, reads.language, reads.names, reads.myHandle);
        if (body) blocksOf(body);
      } catch {
        // Ahead of time only: the row works it out itself when it draws.
      }
    }
    cancel = at >= 0 ? whenIdle(slice) : null;
  };
  cancel = whenIdle(slice);
  return () => cancel?.();
}
