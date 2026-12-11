import type { MessagePin, ThreadInfo } from "@agenteschat/client";
import { useChannelThreads, usePins } from "@agenteschat/client";
import { relativeTime } from "@agenteschat/client/lib/format";
import { pinPreview } from "@agenteschat/client/lib/pins";
import { threadMessageCount, threadTitle } from "@agenteschat/client/lib/threads";
import { Avatar, Button } from "@agenteschat/ui";
import { Link, useNavigate } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { ActorAvatar } from "@/components/AgentAvatar";
import { useChannelActions } from "@/components/channel-actions";
import { useOrg } from "@/components/org-context";
import { SideSection } from "@/components/SideColumn";
import { useDirectory } from "@/hooks/useDirectory";
import { useNow } from "@/hooks/useNow";

/** Threads listed before "See all". */
const THREADS = 3;

/**
 * What a channel's right column reads for its threads and pins, once: the column waits on both (with its files) before
 * it shows, so no section comes in over another one already showing.
 */
export interface ChannelSideRead {
  threads: ThreadInfo[];
  /** More threads than the first page holds. */
  moreThreads: boolean;
  pins: MessagePin[];
  pending: boolean;
}

/** The channel's threads (its newest activity first) and pins, for a member; nothing for anyone else. */
export function useChannelSideRead(channelId: string, member: boolean): ChannelSideRead {
  const { org } = useOrg();
  const threads = useChannelThreads(org.id, channelId, "all", member);
  const pins = usePins(org.id, channelId, member);
  return {
    threads: threads.data?.threads ?? [],
    moreThreads: Boolean(threads.data?.nextCursor),
    pins: pins.data ?? [],
    // Loading, not pending: a read that never runs (not a member, no pins here) waits on nothing.
    pending: threads.isLoading || pins.isLoading,
  };
}

/**
 * The channel's threads, the newest activity first: each opens beside the conversation, as from its line in it; "See
 * all" opens Threads on this channel. None: no section.
 */
export function ChannelThreadsSection({ channelId, read }: { channelId: string; read: ChannelSideRead }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const navigate = useNavigate();
  const actions = useChannelActions();
  const now = useNow(60_000);
  const { threads } = read;
  const starter = (thread: ThreadInfo) => dir.authorName(thread.rootAuthor as Parameters<typeof dir.authorName>[0]);
  // No title and a first message with no words (a file, a GIF, a card): named by who started it.
  const titleOf = (thread: ThreadInfo) => threadTitle(thread) || t("sideColumn.threadBy", { name: starter(thread) });
  if (threads.length === 0) return null;
  const go = (threadId: string) => {
    if (actions?.openThread) actions.openThread(threadId);
    else void navigate({ to: "/org/$orgId/threads/$threadId", params: { orgId: org.id, threadId } });
  };
  return (
    <SideSection
      id="threads"
      title={t("threads.popover.title")}
      count={read.moreThreads ? t("threads.popover.many", { count: threads.length }) : threads.length}
      action={
        <Link
          to="/org/$orgId/threads"
          params={{ orgId: org.id }}
          search={{ channel: channelId }}
          className="side-sec__all"
        >
          {t("sideColumn.seeAllThreads")}
        </Link>
      }
    >
      <ul className="side-rows">
        {threads.slice(0, THREADS).map((thread) => (
          <SideLine
            key={thread.id}
            author={thread.rootAuthor}
            authorName={starter(thread)}
            title={titleOf(thread)}
            at={thread.lastActivityAt}
            when={relativeTime(t, i18n.language, thread.lastActivityAt, new Date(now))}
            sub={t("threads.messages", { count: threadMessageCount(thread) })}
            onOpen={() => go(thread.id)}
          />
        ))}
      </ul>
    </SideSection>
  );
}

/**
 * The channel's pins, the latest first, every one (a pin is a choice, never a flood): its words on the line, who wrote
 * it under them; a press goes to the message (a thread's opens its thread at it). None: no section (the pinned bar
 * over the conversation still shows the latest).
 */
export function ChannelPinsSection({ read }: { read: ChannelSideRead }) {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const actions = useChannelActions();
  const now = useNow(60_000);
  const { pins } = read;
  if (pins.length === 0) return null;
  const go = (p: MessagePin) => {
    if (p.threadId && actions?.openThread) actions.openThread(p.threadId, p.messageId);
    else actions?.jumpTo?.(p.messageId);
  };
  return (
    <SideSection id="pins" title={t("channel.pins.title")} count={pins.length}>
      <ul className="side-rows">
        {pins.map((p) => (
          <SideLine
            key={p.messageId}
            author={p.message.author}
            authorName={dir.authorName(p.message.author, p.message.meta)}
            title={pinPreview(t, p)}
            at={p.message.createdAt}
            when={relativeTime(t, i18n.language, p.message.createdAt, new Date(now))}
            sub={dir.authorName(p.message.author, p.message.meta)}
            onOpen={() => go(p)}
          />
        ))}
      </ul>
    </SideSection>
  );
}

/**
 * One row of the column, as a file's (`SideColumn`) and a member's: the face of who started it (or wrote the pinned
 * message) in the faces' place, its one line cut with "…" and when, a line under it.
 */
function SideLine({
  author,
  authorName,
  title,
  at,
  when,
  sub,
  onOpen,
}: {
  author: { type: string; id: string | null };
  authorName: string;
  title: string;
  at: string;
  when: string;
  sub: ReactNode;
  onOpen: () => void;
}) {
  return (
    <li>
      <Button variant="ghost" className="side-row side-row--press" title={title} onClick={onOpen}>
        {(author.type === "person" || author.type === "agent") && author.id ? (
          <ActorAvatar actor={{ type: author.type, id: author.id }} name={authorName} size="sm" />
        ) : (
          <Avatar size="sm" name={authorName} />
        )}
        <span className="side-row__text">
          <span className="side-row__line ac-captop">
            <span className="side-row__title">{title}</span>
            <time className="side-row__time" dateTime={at}>
              {when}
            </time>
          </span>
          <span className="side-row__sub">{sub}</span>
        </span>
      </Button>
    </li>
  );
}
