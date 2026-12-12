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
  Disclosure,
  EmptyState,
  Field,
  Icon,
  Input,
  Locked,
  MenuCheckboxItem,
  MenuNote,
  MenuRadioGroup,
  MenuSeparator,
  MenuSub,
  MoreMenu,
  Popover,
  SearchField,
  Section,
  Segmented,
  Select,
  SettingRow,
  Switch,
  Textarea,
  Toolbar,
} from "@agenteschat/ui";
import { type ComponentProps, useState } from "react";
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
        <pre className="forum-approval-preview" dir="auto" translate="no">
          {card.preview}
        </pre>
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
        if (item.mode === "toggle")
          return (
            <SettingRow key={key} title={item.label}>
              <Switch checked={item.active} onCheckedChange={item.run} />
            </SettingRow>
          );
        if (item.mode === "remove")
          return (
            <Button
              key={key}
              iconOnly
              icon="trash"
              variant="ghost"
              title={item.label}
              aria-label={item.label}
              onClick={item.run}
            />
          );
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
function SettingsFold(props: ComponentProps<typeof Disclosure>) {
  const [open, setOpen] = useState(props.defaultOpen ?? false);
  return <Disclosure {...props} open={open} onOpenChange={setOpen} />;
}
function Settings({ config }: { config: ReturnType<typeof useSettingsDraft> }) {
  const { t } = useTranslation();
  const [section, setSection] = useState<"tags" | "templates" | "rules">("tags");
  return (
    <div className="forum-stack forum-settings">
      <Segmented
        block
        label={t("forum.settings")}
        value={section}
        onValueChange={setSection}
        options={(["tags", "templates", "rules"] as const).map((value) => ({
          value,
          label: t(`forum.${value}`),
          count: config[value].length,
        }))}
      />
      {section === "tags" && (
        <Section title={t("forum.tags")}>
          <span className="forum-note">{t("forum.tagsHint")}</span>
          <Field label={t("forum.tagList")}>
            <Input value={config.raw} onChange={(e) => config.setRaw(e.target.value)} />
          </Field>
          {config.tags.length > 0 && (
            <div className="forum-row">
              {config.tags.map((tag) => (
                <Button
                  size="sm"
                  key={tag}
                  wrap
                  aria-label={`${t("forum.remove")} ${tag}`}
                  onClick={() => config.setRaw(config.tags.filter((x) => x !== tag).join(", "))}
                >
                  {tag}
                  <Icon name="close" size={14} />
                </Button>
              ))}
            </div>
          )}
        </Section>
      )}
      {(["templates", "rules"] as const).map((kind) => {
        if (kind !== section) return null;
        const rules = kind === "rules";
        const items = config[kind];
        return (
          <Section
            key={kind}
            title={t(rules ? "forum.rules" : "forum.templates")}
            action={
              <Button
                size="sm"
                wrap
                icon="plus"
                disabled={items.length >= (rules ? 32 : 20)}
                onClick={rules ? config.addRule : config.addTemplate}
              >
                {t(rules ? "forum.addRule" : "forum.addTemplate")}
              </Button>
            }
          >
            <span className="forum-note">{t(rules ? "forum.rulesHint" : "forum.templatesHint")}</span>
            {items.map((item) => (
              <SettingsFold
                key={item.id}
                className="forum-fold"
                defaultOpen={!!item.error}
                face={<Icon name={rules ? "bolt" : "file"} />}
                summary={item.name.trim() || t(rules ? "forum.rule" : "forum.template")}
                end={<span className="forum-count">{item.entries.length}</span>}
              >
                <div className="forum-stack">
                  {item.rows.map((row) => (
                    <div className="forum-edit-row" key={row[0]?.label}>
                      <Controls items={row} />
                    </div>
                  ))}
                  {item.conditions && (
                    <SettingsFold
                      summary={t("forum.conditions")}
                      defaultOpen={item.conditions.some((c) => c.kind === "select" && !!c.value)}
                    >
                      <div className="forum-grid">
                        <Controls items={item.conditions} />
                      </div>
                    </SettingsFold>
                  )}
                  {rules && <strong>{t("forum.actions")}</strong>}
                  {item.entries.map((row, index) => (
                    <div className="forum-edit-row" key={index.toString()}>
                      <Controls items={row} />
                    </div>
                  ))}
                  <div className="forum-row">
                    <Button size="sm" icon="plus" disabled={item.entries.length >= (rules ? 8 : 24)} onClick={item.add}>
                      {t(rules ? "forum.addAction" : "forum.addField")}
                    </Button>
                    <Button size="sm" variant="ghost" icon="trash" onClick={item.remove}>
                      {t("forum.remove")} · {t(rules ? "forum.rule" : "forum.template")}
                    </Button>
                  </div>
                </div>
              </SettingsFold>
            ))}
          </Section>
        );
      })}
    </div>
  );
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
    <Dialog open size="md" title={t(settings ? "forum.settings" : "forum.new")} onOpenChange={(v) => !v && close()}>
      <DialogBody>
        <Locked when={mutation.isPending}>
          {settings ? (
            <Settings config={config} />
          ) : (
            <div className="forum-stack">
              <Controls items={draft.controls} />
            </div>
          )}
        </Locked>
      </DialogBody>
      <DialogFooter
        busyNote={settings && mutation.isPending ? t("forum.saving") : undefined}
        note={
          mutation.error ? (
            <span className="forum-high" role="alert">
              {errorText(t, mutation.error)}
            </span>
          ) : settings && config.error ? (
            <span role="status" className="forum-note">
              {config.error}
            </span>
          ) : null
        }
      >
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
  const { selectors, tags, actions, fields, answer, follow } = usePostControls(t, f, org, m.channelId, m.id, p, update);
  const busy = f.patch.isPending || follow.isPending;
  const error = follow.error ?? (f.patch.variables?.id === m.id ? f.patch.error : null);
  return (
    <>
      {p.resolvePending && <MenuNote>{t("forum.pending")}</MenuNote>}
      {selectors.map((item) => (
        <MenuSub
          key={item.id}
          icon={item.icon}
          label={
            <span className="forum-option">
              {item.label}
              {item.id !== "solution" && <span className="forum-option-value">{item.current}</span>}
            </span>
          }
        >
          <MenuRadioGroup
            label={item.label}
            value={item.value}
            options={item.options.map(({ value, label }) => ({
              value,
              label: <span className="forum-option-text">{label}</span>,
            }))}
            onValueChange={(value) => {
              if (!busy && value !== item.value) item.change(value);
            }}
          />
          {item.id === "solution" && answer && <MenuNote>{answer}</MenuNote>}
        </MenuSub>
      ))}
      {tags.length > 0 && (
        <MenuSub
          icon="list"
          label={
            <span className="forum-option">
              {t("forum.tags")}
              <span className="forum-count">{p.tags.length}</span>
            </span>
          }
        >
          {tags.map((tag) => (
            <MenuCheckboxItem
              key={tag.label}
              disabled={busy}
              checked={tag.active}
              onCheckedChange={tag.run}
              leading={<span className="forum-swatch" style={{ backgroundColor: `var(--${tagTone(tag.label)})` }} />}
            >
              <span className="forum-option-text">{tag.label}</span>
            </MenuCheckboxItem>
          ))}
        </MenuSub>
      )}
      <MenuSeparator />
      {actions.map((action) => (
        <MenuCheckboxItem
          key={action.icon}
          disabled={busy}
          icon={action.icon}
          checked={action.active}
          onCheckedChange={action.run}
        >
          <span className="forum-option-text">{action.label}</span>
        </MenuCheckboxItem>
      ))}
      {fields.length > 0 && <MenuSeparator />}
      {fields.map((field) => (
        <MenuNote key={field.key}>
          <strong>{field.label}</strong> {field.value}
        </MenuNote>
      ))}
      {error && (
        <MenuNote>
          <span role="alert">{errorText(t, error)}</span>
        </MenuNote>
      )}
    </>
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
  const { t, i18n } = useTranslation();
  const f = useForum(org, channel);
  const [editor, setEditor] = useState<"new" | "settings" | null>(null);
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
  const { fields, chips, clear, search, sort, sorts } = filterControls(t, f);
  return (
    <div className="forum-stack forum-view">
      <Toolbar
        label={t("forum.filters")}
        search={
          <SearchField
            size="sm"
            aria-label={t("forum.search")}
            placeholder={t("forum.search")}
            value={f.filters.search}
            onChange={(e) => search(e.target.value)}
            onClear={() => search("")}
            clearLabel={`${t("forum.remove")} · ${t("forum.search")}`}
          />
        }
        actions={
          <>
            {f.settings.data.canManage && (
              <Button
                iconOnly
                variant="ghost"
                size="sm"
                icon="settings"
                aria-label={t("forum.settings")}
                title={t("forum.settings")}
                onClick={() => {
                  f.save.reset();
                  setEditor("settings");
                }}
              />
            )}
            <Button
              size="sm"
              icon="plus"
              variant="primary"
              onClick={() => {
                f.create.reset();
                setEditor("new");
              }}
            >
              {t("forum.new")}
            </Button>
          </>
        }
      >
        <Segmented
          size="sm"
          label={t("forum.view")}
          value={f.board ? "board" : "list"}
          onValueChange={(v) => f.setBoard(v === "board")}
          options={[
            { value: "list", mark: <Icon name="list" size={16} />, label: t("forum.list") },
            { value: "board", mark: <Icon name="grid" size={16} />, label: t("forum.board") },
          ]}
        />
        <Select size="sm" aria-label={t("forum.sort")} value={f.filters.sort} options={sorts} onValueChange={sort} />
        <Popover
          label={t("forum.filters")}
          open={filters}
          onOpenChange={setFilters}
          side="bottom"
          align="end"
          trigger={
            <Button size="sm" icon="filter" variant={chips.length ? "default" : "ghost"}>
              {t("forum.filters")}
              {chips.length > 0 && <span className="forum-count">{chips.length}</span>}
            </Button>
          }
        >
          <div className="forum-stack forum-filters">
            <strong>{t("forum.filters")}</strong>
            <div className="forum-grid">
              <Controls items={fields} />
            </div>
            <div className="forum-row">
              <Button variant="ghost" size="sm" disabled={!chips.length} onClick={clear}>
                {t("forum.clear")}
              </Button>
              <Button variant="primary" size="sm" onClick={() => setFilters(false)}>
                {t("forum.done")}
              </Button>
            </div>
          </div>
        </Popover>
      </Toolbar>
      {chips.length > 0 && (
        <div className="forum-row">
          {chips.map((chip) => (
            <Button
              key={chip.label}
              size="sm"
              wrap
              aria-label={`${t("forum.remove")} ${chip.label}`}
              onClick={chip.remove}
            >
              {chip.label}
              <Icon name="close" size={14} />
            </Button>
          ))}
          <Button size="sm" variant="ghost" onClick={clear}>
            {t("forum.clear")}
          </Button>
        </div>
      )}
      {f.save.isSuccess && (
        <span className="forum-note" role="status">
          {t("forum.saved")}
        </span>
      )}
      {f.patch.error && <p role="alert">{errorText(t, f.patch.error)}</p>}
      <div className={f.board ? "forum-board" : "forum-stack forum-list"}>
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
                <strong className="forum-lane" data-status={status}>
                  {t(`forum.${status}`)} <span className="forum-count">{posts.length}</span>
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
                    data-unread={unread}
                    draggable={f.board && !p.resolvePending && !(p.externalId && p.status === "resolved")}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", m.id);
                      setDrag(post);
                    }}
                    onDragEnd={() => setDrag(null)}
                  >
                    <div className="forum-card-head">
                      <div className="forum-row">
                        {unread && <strong>{t("forum.unread")}</strong>}
                        {p.pinned && <Icon name="pin" size={14} label={t("forum.pinned")} />}
                        {!f.board && (
                          <span className="forum-lane" data-status={p.status}>
                            {t(`forum.${p.status}`)}
                          </span>
                        )}
                        {p.priority === "high" && <strong className="forum-high">{t("forum.high")}</strong>}
                        {p.tags.map((tag) => (
                          <span key={tag} className="forum-tag" style={{ color: `var(--${tagTone(tag)})` }}>
                            {tag}
                          </span>
                        ))}
                      </div>
                      <MoreMenu label={t("forum.manage")}>
                        <Details org={org} post={post} f={f} update={(data) => change(post, data)} />
                      </MoreMenu>
                    </div>
                    <Button variant="bare" className="forum-title" onClick={() => open(m.id)}>
                      {p.title}
                    </Button>
                    <div className="forum-preview">{m.body.replace(/\s+/g, " ").trim().slice(0, 320)}</div>
                    <div className="forum-row forum-meta">
                      <time dateTime={m.replies?.lastAt ?? m.createdAt} title={t("forum.activity")}>
                        {new Date(m.replies?.lastAt ?? m.createdAt).toLocaleString(i18n.language, {
                          month: "short",
                          day: "numeric",
                          hour: "numeric",
                          minute: "2-digit",
                        })}
                      </time>
                      <Button size="sm" variant="quiet" icon="thread" onClick={() => open(m.id)}>
                        {t("forum.replies")} ({m.replies?.count ?? 0})
                      </Button>
                      <span>{person?.name ?? t("forum.unassigned")}</span>
                      {p.solutionId && <strong>{t("forum.solution")}</strong>}
                      {url && (
                        <Button asChild variant="quiet" size="sm">
                          <a href={url} target="_blank" rel="noopener noreferrer">
                            <Icon name="external" size={14} />
                            {t("forum.external")}
                          </a>
                        </Button>
                      )}
                      {p.resolvePending && <span role="status">{t("forum.pending")}</span>}
                    </div>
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
