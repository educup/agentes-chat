import type { Channel, Message } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  actionLinks,
  type Forum,
  type ForumPatch,
  needsConfirmation,
  safeLink,
  tagTone,
  useForum,
  useForumSave,
} from "@agenteschat/client/lib/forum";
import {
  type Control,
  filterControls,
  usePostControls,
  usePostDraft,
  useSettingsDraft,
} from "@agenteschat/client/lib/forum-controls";
import { useMessageApproval } from "@agenteschat/client/lib/message-approval";
import {
  Button,
  Dialog,
  DialogBody,
  DialogFooter,
  EmptyState,
  Field,
  Input,
  Locked,
  Select,
  Textarea,
} from "@agenteschat/ui";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ErrorState, LoadingList } from "./Loading";
import "./forum.css";

export function LayoutChoice({ value, change }: { value: string; change: (v: "chat" | "forum") => void }) {
  const { t } = useTranslation();
  return (
    <Field label={t("forum.layout")}>
      <Select
        value={value}
        options={(["chat", "forum"] as const).map((v) => ({ value: v, label: t(`forum.${v}`) }))}
        onValueChange={(v) => change(v === "forum" ? "forum" : "chat")}
      />
    </Field>
  );
}
export function LayoutSetting({ org, channel }: { org: string; channel: Channel }) {
  const { t } = useTranslation();
  const save = useForumSave(org, channel.id);
  return (
    <Locked when={save.isPending}>
      <LayoutChoice value={channel.layout ?? "chat"} change={(layout) => save.mutate({ layout })} />
      {save.error && <p role="alert">{errorText(t, save.error)}</p>}
    </Locked>
  );
}
export function AgentDecision({ org, message, viewer }: { org: string; message: Message; viewer: string | null }) {
  const { t } = useTranslation();
  const card = useMessageApproval(org, message, viewer);
  if (!card) return null;
  return (
    <div className="forum-stack forum-card">
      {card.title && <strong>{card.title}</strong>}
      {card.preview && (
        <div style={{ whiteSpace: "pre-wrap" }} dir="auto" translate="no">
          {card.preview}
        </div>
      )}
      <span role="status">{t(`messageApproval.${card.status}`)}</span>
      {card.error && <span role="alert">{errorText(t, card.error)}</span>}
      {card.decide && (
        <div className="forum-row">
          <Button
            type="button"
            variant="primary"
            loading={card.pending === "approve"}
            disabled={!!card.pending}
            onClick={() => card.decide?.("approve")}
          >
            {t("messageApproval.approve")}
          </Button>
          <Button
            type="button"
            loading={card.pending === "reject"}
            disabled={!!card.pending}
            onClick={() => card.decide?.("reject")}
          >
            {t("common.cancel")}
          </Button>
        </div>
      )}
    </div>
  );
}
export function ActionLinks({ message }: { message: Message }) {
  return actionLinks(message).map(({ label, url }) => (
    <Button asChild key={url}>
      <a href={url} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    </Button>
  ));
}
function Controls({ items }: { items: Control[] }) {
  return items.map((item, index) => {
    const key = item.kind + index;
    switch (item.kind) {
      case "heading":
        return <strong key={key}>{item.label}</strong>;
      case "action":
        return (
          <Button
            key={key}
            size="sm"
            aria-pressed={item.active}
            variant={item.active ? "primary" : "default"}
            onClick={item.run}
          >
            {item.label}
          </Button>
        );
      case "select":
        return (
          <Field key={key} label={item.label}>
            <Select value={item.value} onValueChange={item.change} options={item.options} />
          </Field>
        );
      case "text":
        return (
          <Field key={key} label={item.label}>
            {item.long ? (
              <Textarea rows={5} value={item.value} onChange={(e) => item.change(e.target.value)} />
            ) : (
              <Input value={item.value} onChange={(e) => item.change(e.target.value)} />
            )}
          </Field>
        );
      default:
        return null;
    }
  });
}
function Editor({
  f,
  settings,
  close,
  open,
}: {
  f: Forum;
  settings: boolean;
  close: () => void;
  open: (id: string) => void;
}) {
  const { t } = useTranslation();
  const draft = usePostDraft(t, f, (id) => {
    close();
    open(id);
  });
  const config = useSettingsDraft(t, f, close);
  const form = settings ? config : draft;
  const mutation = settings ? f.save : f.create;
  return (
    <Dialog open title={t(settings ? "forum.settings" : "forum.new")} onOpenChange={(v) => !v && close()}>
      <DialogBody>
        <Locked when={mutation.isPending}>
          <div className="forum-stack">
            <Controls items={form.controls} />
          </div>
        </Locked>
        {mutation.error && <p role="alert">{errorText(t, mutation.error)}</p>}
      </DialogBody>
      <DialogFooter>
        <Button onClick={close}>{t("common.cancel")}</Button>
        <Button variant="primary" loading={mutation.isPending} disabled={!form.valid} onClick={form.submit}>
          {t(settings ? "common.save" : "forum.publish")}
        </Button>
      </DialogFooter>
    </Dialog>
  );
}
type Post = Forum["posts"][number];
function Details({ org, post, f, update }: { org: string; post: Post; f: Forum; update: (patch: ForumPatch) => void }) {
  const { t } = useTranslation();
  const { m, p } = post;
  const { controls, answer, follow } = usePostControls(t, f, org, m.channelId, m.id, p, update);
  return (
    <Locked when={f.patch.isPending || follow.isPending}>
      <div className="forum-row">
        <Controls items={controls} />
      </div>
      {follow.error && <p role="alert">{errorText(t, follow.error)}</p>}
      {answer && <blockquote>{answer}</blockquote>}
    </Locked>
  );
}
export function ForumView({
  org,
  channel,
  open,
  selected,
}: {
  org: string;
  channel: string;
  open: (id: string) => void;
  selected?: string;
}) {
  const { t } = useTranslation();
  const f = useForum(org, channel);
  const [editor, setEditor] = useState<"new" | "settings" | null>(null);
  const [details, setDetails] = useState("");
  const [confirm, setConfirm] = useState<{ post: Post; data: ForumPatch } | null>(null);
  const [drag, setDrag] = useState<Post | null>(null);
  const [filters, setFilters] = useState(false);
  if (f.settings.isError || f.list.isError)
    return (
      <ErrorState
        error={f.settings.error ?? f.list.error}
        onRetry={() => {
          void f.settings.refetch();
          void f.list.refetch();
        }}
      />
    );
  if (f.list.isPending || f.settings.isPending) return <LoadingList />;
  const change = (post: Post, data: ForumPatch) => {
    if (f.patch.isPending || (post.p.resolvePending && data.status)) return;
    if (needsConfirmation(post.p, data)) {
      setConfirm({ post, data });
      return;
    }
    f.patch.mutate({ id: post.m.id, data });
  };
  const fields = filterControls(t, f);
  return (
    <div className="forum-stack forum-view">
      <div className="forum-row">
        <Button
          variant="primary"
          onClick={() => {
            f.create.reset();
            setEditor("new");
          }}
        >
          {t("forum.new")}
        </Button>
        <Button onClick={() => f.setBoard(!f.board)}>{t(f.board ? "forum.list" : "forum.board")}</Button>
        <Button aria-expanded={filters} onClick={() => setFilters(!filters)}>
          {t("forum.filters")}
        </Button>
        {f.settings.data.canManage && (
          <Button
            onClick={() => {
              f.save.reset();
              setEditor("settings");
            }}
          >
            {t("forum.settings")}
          </Button>
        )}
      </div>
      <div className="forum-row">
        <Controls items={filters ? fields : fields.slice(0, 2)} />
      </div>
      {f.patch.error && <p role="alert">{errorText(t, f.patch.error)}</p>}
      <div className={f.board ? "forum-board" : "forum-stack"}>
        {f.columns.map((status) => {
          const posts = f.posts.filter(({ p }) => !status || status === p.status);
          return (
            <fieldset
              aria-label={status ? t(`forum.${status}`) : t("forum.list")}
              key={status ?? "list"}
              className="forum-stack"
              onDragOver={(e) => {
                if (status && drag) e.preventDefault();
              }}
              onDrop={(e) => {
                if (!status || !drag) return;
                e.preventDefault();
                if (status !== drag.p.status) change(drag, { status });
                setDrag(null);
              }}
            >
              {status && (
                <strong>
                  {t(`forum.${status}`)} ({posts.length})
                </strong>
              )}
              {!posts.length && <EmptyState size="inline" title={t("forum.empty")} />}
              {posts.map((post) => {
                const { p, m, unread } = post;
                const url = safeLink(p.externalUrl);
                const person = f.roster.find((x) => x.id === p.assigneeId);
                return (
                  <article
                    key={m.id}
                    className="forum-stack forum-card"
                    data-selected={selected === m.id}
                    draggable={f.board && !p.resolvePending && !(p.externalId && p.status === "resolved")}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", m.id);
                      setDrag(post);
                    }}
                    onDragEnd={() => setDrag(null)}
                  >
                    <div className="forum-row">
                      {unread && <strong>{t("forum.unread")}</strong>}
                      {p.pinned && <strong>{t("forum.pinned")}</strong>}
                      <span>{t(`forum.${p.status}`)}</span>
                      {p.priority === "high" && <strong className="forum-high">{t("forum.high")}</strong>}
                      {p.tags.map((tag) => (
                        <span key={tag} className="forum-tag" style={{ color: `var(--${tagTone(tag)})` }}>
                          {tag}
                        </span>
                      ))}
                    </div>
                    <Button variant="bare" className="forum-title" onClick={() => open(m.id)}>
                      {p.title}
                    </Button>
                    <div className="forum-preview">{m.body.slice(0, 240)}</div>
                    <div className="forum-row">
                      <Button size="sm" onClick={() => open(m.id)}>
                        {t("forum.replies")} ({m.replies?.count ?? 0})
                      </Button>
                      <span>{person?.name ?? t("forum.unassigned")}</span>
                      {p.solutionId && <strong>{t("forum.solution")}</strong>}
                      {url && (
                        <Button asChild size="sm">
                          <a href={url} target="_blank" rel="noopener noreferrer">
                            {t("forum.external")}
                          </a>
                        </Button>
                      )}
                      {p.resolvePending && <span role="status">{t("forum.pending")}</span>}
                      <Button
                        size="sm"
                        aria-expanded={details === m.id}
                        onClick={() => setDetails(details === m.id ? "" : m.id)}
                      >
                        {t("forum.manage")}
                      </Button>
                    </div>
                    {details === m.id && <Details org={org} post={post} f={f} update={(data) => change(post, data)} />}
                  </article>
                );
              })}
            </fieldset>
          );
        })}
      </div>
      {f.list.hasNextPage && (
        <Button loading={f.list.isFetchingNextPage} onClick={() => void f.list.fetchNextPage()}>
          {t("forum.more")}
        </Button>
      )}
      {editor && <Editor f={f} settings={editor === "settings"} close={() => setEditor(null)} open={open} />}
      {confirm && (
        <Dialog
          open
          size="sm"
          title={t("forum.confirm")}
          description={confirm.post.p.title}
          onOpenChange={(v) => !v && setConfirm(null)}
        >
          {f.patch.error && (
            <DialogBody>
              <p role="alert">{errorText(t, f.patch.error)}</p>
            </DialogBody>
          )}
          <DialogFooter>
            <Button onClick={() => setConfirm(null)}>{t("common.cancel")}</Button>
            <Button
              variant="primary"
              loading={f.patch.isPending}
              onClick={() =>
                f.patch.mutate({ id: confirm.post.m.id, data: confirm.data }, { onSuccess: () => setConfirm(null) })
              }
            >
              {t("forum.resolve")}
            </Button>
          </DialogFooter>
        </Dialog>
      )}
    </div>
  );
}
