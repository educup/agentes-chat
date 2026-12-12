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
  type SettingsItem,
  usePostControls,
  usePostDraft,
  useSettingsDraft,
} from "@agenteschat/client/lib/forum-controls";
import { useMessageApproval } from "@agenteschat/client/lib/message-approval";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Linking, ScrollView, StyleSheet, View } from "react-native";
import {
  Button,
  EmptyState,
  GroupedList,
  GroupedRow,
  IconButton,
  Locked,
  SearchField,
  Segmented,
  Sheet,
  SheetBar,
  SkeletonList,
  Text,
  Toggle,
} from "@/ui";
import { LabeledInput } from "@/ui/LabeledInput";
import { router } from "@/ui/navigation";
import { chatHref } from "../links/logic";
import { chooseAction, confirmAction } from "../settings/parts";
import { LoadFailed } from "../shared/FirstUse";
import { useColors, useErrorToast, useOrgId } from "../shared/hooks";

export function LayoutChoice({ value, change }: { value: string; change: (v: "chat" | "forum") => void }) {
  const { t } = useTranslation();
  return (
    <Segmented
      wide
      value={value}
      onChange={(v) => change(v === "forum" ? "forum" : "chat")}
      items={(["chat", "forum"] as const).map((key) => ({ key, label: t(`forum.${key}`) }))}
    />
  );
}
export function LayoutSetting({ channel }: { channel: Channel }) {
  const save = useForumSave(useOrgId(), channel.id);
  const failed = useErrorToast();
  return (
    <Locked when={save.isPending}>
      <LayoutChoice
        value={channel.layout ?? "chat"}
        change={(layout) => save.mutate({ layout }, { onError: failed })}
      />
    </Locked>
  );
}
function External({ label, url }: { label: string; url: string }) {
  const failed = useErrorToast();
  return <Button variant="text" size="sm" wrap label={label} onPress={() => void Linking.openURL(url).catch(failed)} />;
}
export function AgentDecision({ message, viewer }: { message: Message; viewer: string | null }) {
  const { t } = useTranslation();
  const c = useColors();
  const card = useMessageApproval(useOrgId(), message, viewer);
  if (!card) return null;
  return (
    <View style={[styles.card, { backgroundColor: c.sunken }]}>
      {card.title && <Text variant="cardTitle">{card.title}</Text>}
      {card.preview && <Text selectable>{card.preview}</Text>}
      <Text accessibilityLiveRegion="polite">{t(`messageApproval.${card.status}`)}</Text>
      {card.error && <Text tone="danger">{errorText(t, card.error)}</Text>}
      {card.decide && (
        <View style={styles.row}>
          <Button
            variant="primary"
            wrap
            label={t("messageApproval.approve")}
            loading={card.pending === "approve"}
            disabled={!!card.pending}
            onPress={() => card.decide?.("approve")}
          />
          <Button
            variant="secondary"
            wrap
            label={t("common.cancel")}
            loading={card.pending === "reject"}
            disabled={!!card.pending}
            onPress={() => card.decide?.("reject")}
          />
        </View>
      )}
    </View>
  );
}
export function ActionLinks({ message }: { message: Message }) {
  return actionLinks(message).map(({ label, url }) => <External key={url} label={label} url={url} />);
}
function Controls({ items }: { items: Control[] }) {
  const { t } = useTranslation();
  return items.map((item, index) => {
    const key = item.kind + index;
    switch (item.kind) {
      case "heading":
        return (
          <Text key={key} variant="cardTitle">
            {item.label}
          </Text>
        );
      case "action":
        if (item.mode === "toggle")
          return <Toggle key={key} label={item.label} value={item.active} onChange={item.run} />;
        return (
          <Button
            key={key}
            size="sm"
            wrap
            variant={item.active ? "primary" : "secondary"}
            label={item.label}
            onPress={item.run}
          />
        );
      case "text":
        return (
          <LabeledInput
            key={key}
            label={item.label}
            value={item.value}
            multiline={item.long}
            onChangeText={item.change}
          />
        );
      case "select":
        return (
          <GroupedList key={key}>
            <GroupedRow
              label={item.label}
              sub={item.options.find((o) => o.value === item.value)?.label ?? t("forum.none")}
              chevron
              onPress={() =>
                chooseAction(
                  item.label,
                  item.options.map((o) => ({ label: o.label, onPress: () => item.change(o.value) })),
                  t("common.cancel"),
                )
              }
            />
          </GroupedList>
        );
      default:
        return null;
    }
  });
}
function Item({ item, rule }: { item: SettingsItem; rule: boolean }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(!item.name);
  const c = useColors();
  return (
    <View style={[styles.card, { backgroundColor: c.sunken }]}>
      <GroupedList>
        <GroupedRow
          label={item.name.trim() || t(rule ? "forum.rule" : "forum.template")}
          sub={item.error}
          chevron
          onPress={() => setExpanded(!expanded)}
        />
      </GroupedList>
      {expanded && (
        <>
          <Controls items={item.rows.flat()} />
          {item.conditions && (
            <>
              <Text variant="cardTitle">{t("forum.conditions")}</Text>
              <Controls items={item.conditions} />
              <Text variant="cardTitle">{t("forum.actions")}</Text>
            </>
          )}
          <Controls items={item.entries.flat()} />
          <Button
            variant="secondary"
            label={t(rule ? "forum.addAction" : "forum.addField")}
            disabled={item.entries.length >= (rule ? 8 : 24)}
            onPress={item.add}
          />
          <Button
            variant="text"
            label={`${t("forum.remove")} · ${t(rule ? "forum.rule" : "forum.template")}`}
            onPress={item.remove}
          />
        </>
      )}
    </View>
  );
}
function Settings({ config }: { config: ReturnType<typeof useSettingsDraft> }) {
  const { t } = useTranslation();
  return (
    <>
      <Text variant="title3">{t("forum.tags")}</Text>
      <Text tone="muted">{t("forum.tagsHint")}</Text>
      <LabeledInput multiline={false} label={t("forum.tagList")} value={config.raw} onChangeText={config.setRaw} />
      {(["templates", "rules"] as const).map((kind) => {
        const rule = kind === "rules";
        return (
          <View style={styles.stack} key={kind}>
            <Text variant="title3">{t(rule ? "forum.rules" : "forum.templates")}</Text>
            <Text tone="muted">{t(rule ? "forum.rulesHint" : "forum.templatesHint")}</Text>
            {config[kind].map((item) => (
              <Item key={item.id} item={item} rule={rule} />
            ))}
            <Button
              variant="secondary"
              label={t(rule ? "forum.addRule" : "forum.addTemplate")}
              disabled={config[kind].length >= (rule ? 32 : 20)}
              onPress={rule ? config.addRule : config.addTemplate}
            />
          </View>
        );
      })}
      {config.error && (
        <Text tone="danger" accessibilityLiveRegion="polite">
          {config.error}
        </Text>
      )}
    </>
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
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.page}>
      <Text variant="title">{t(settings ? "forum.settings" : "forum.new")}</Text>
      <Locked when={mutation.isPending} style={styles.stack}>
        {settings ? <Settings config={config} /> : <Controls items={draft.controls} />}
      </Locked>
      {mutation.error && <Text tone="danger">{errorText(t, mutation.error)}</Text>}
      <Button
        variant="primary"
        label={t(settings ? "common.save" : "forum.publish")}
        loading={mutation.isPending}
        disabled={!form.valid}
        onPress={form.submit}
      />
      <Button variant="text" label={t("common.cancel")} onPress={close} />
    </ScrollView>
  );
}
type Post = Forum["posts"][number];
function Details({ post, f, close }: { post: Post; f: Forum; close: () => void }) {
  const [page, setPage] = useState("");
  const { t } = useTranslation();
  const { p, m } = post;
  const change = (data: ForumPatch) => {
    const submit = () => f.patch.mutate({ id: m.id, data });
    if (needsConfirmation(p, data))
      confirmAction({
        title: t("forum.confirm"),
        text: p.title,
        action: t("forum.resolve"),
        cancel: t("common.cancel"),
        onConfirm: submit,
      });
    else submit();
  };
  const { selectors, tags, actions, fields, follow, answer } = usePostControls(
    t,
    f,
    useOrgId(),
    m.channelId,
    m.id,
    p,
    change,
  );
  const picker = selectors.find((item) => item.id === page);
  const pickingTags = page === "tags";
  const back = () => setPage("");
  return (
    <Sheet open onClose={close}>
      <SheetBar
        title={picker?.label ?? t(pickingTags ? "forum.tags" : "forum.manage")}
        icon={picker || pickingTags ? "back" : "x"}
        onClose={picker || pickingTags ? back : close}
      />
      <Text variant="cardTitle" numberOfLines={2}>
        {p.title}
      </Text>
      <Locked when={f.patch.isPending || follow.isPending} style={styles.stack}>
        {picker ? (
          <GroupedList>
            {picker.options.map((option) => (
              <GroupedRow
                key={option.value}
                label={option.label}
                checked={picker.value === option.value}
                onPress={() => {
                  back();
                  if (picker.value !== option.value) picker.change(option.value);
                }}
              />
            ))}
          </GroupedList>
        ) : pickingTags ? (
          <GroupedList>
            {tags.map((tag) => (
              <GroupedRow key={tag.label} label={tag.label} toggle={tag.active} onPress={tag.run} />
            ))}
          </GroupedList>
        ) : (
          <>
            {p.resolvePending && <Text tone="muted">{t("forum.pending")}</Text>}
            <GroupedList>
              {selectors.map((item) => (
                <GroupedRow
                  key={item.id}
                  icon={item.icon}
                  label={item.label}
                  value={item.current}
                  valueTone={item.id === "priority" && item.value === "high" ? "danger" : undefined}
                  chevron
                  onPress={() => setPage(item.id)}
                />
              ))}
              {tags.length > 0 && (
                <GroupedRow
                  label={t("forum.tags")}
                  icon="list"
                  value={p.tags.join(", ") || t("forum.none")}
                  chevron
                  onPress={() => setPage("tags")}
                />
              )}
            </GroupedList>
            <GroupedList>
              {actions.map((action) => (
                <GroupedRow
                  key={action.icon}
                  icon={action.icon}
                  label={action.label}
                  toggle={action.active}
                  onPress={action.run}
                />
              ))}
            </GroupedList>
            {answer && <Text tone="ok">{answer}</Text>}
            <GroupedList>
              {fields.map((field) => (
                <GroupedRow key={field.key} label={field.label} sub={field.value} subLines={0} />
              ))}
            </GroupedList>
          </>
        )}
        {follow.error && <Text tone="danger">{errorText(t, follow.error)}</Text>}
        {f.patch.error && <Text tone="danger">{errorText(t, f.patch.error)}</Text>}
      </Locked>
      {pickingTags && <Button variant="primary" label={t("forum.done")} onPress={back} />}
    </Sheet>
  );
}
export function ForumView({ channel }: { channel: string }) {
  const { t } = useTranslation();
  const c = useColors();
  const f = useForum(useOrgId(), channel);
  const [editor, setEditor] = useState<"new" | "settings" | null>(null);
  const [details, setDetails] = useState("");
  const [filters, setFilters] = useState(false);
  const open = (id: string) => router.push(chatHref(channel, id));
  if (f.list.isError || f.settings.isError)
    return (
      <LoadFailed
        onRetry={() => {
          void f.list.refetch();
          void f.settings.refetch();
        }}
      />
    );
  if (f.list.isPending || f.settings.isPending) return <SkeletonList rows={4} />;
  const { fields, chips, clear, search, sort, sorts } = filterControls(t, f);
  const selected = f.posts.find((post) => post.m.id === details);
  const columns = f.columns.map((status) => {
    const posts = f.posts.filter(({ p }) => !status || status === p.status);
    return (
      <View key={status ?? "list"} style={[styles.stack, f.board && styles.lane]}>
        {status && (
          <Text variant="title3">
            {t(`forum.${status}`)} ({posts.length})
          </Text>
        )}
        {!posts.length && <EmptyState title={t("forum.empty")} size="inline" />}
        {posts.map((post) => {
          const { m, p, unread } = post;
          const url = safeLink(p.externalUrl);
          return (
            <View key={m.id} style={[styles.card, { backgroundColor: c.sunken }]}>
              <View style={styles.head}>
                <View style={[styles.row, styles.indicators]}>
                  {unread && <Text variant="label">{t("forum.unread")}</Text>}
                  {p.pinned && <Text variant="label">{t("forum.pinned")}</Text>}
                  <Text variant="label">{t(`forum.${p.status}`)}</Text>
                  {p.priority === "high" && <Text tone="danger">{t("forum.high")}</Text>}
                  {p.tags.map((tag) => (
                    <Text variant="label" key={tag} style={{ color: c[tagTone(tag)] }}>
                      {tag}
                    </Text>
                  ))}
                </View>
                <IconButton
                  icon="more"
                  label={t("forum.manage")}
                  onPress={() => {
                    f.patch.reset();
                    setDetails(m.id);
                  }}
                />
              </View>
              <GroupedList>
                <GroupedRow
                  label={p.title}
                  sub={m.body.replace(/\s+/g, " ").trim().slice(0, 180)}
                  subLines={3}
                  chevron
                  onPress={() => open(m.id)}
                />
              </GroupedList>
              <Text tone="muted">
                {t("forum.replies")} ({m.replies?.count ?? 0}) ·{" "}
                {f.roster.find((x) => x.id === p.assigneeId)?.name ?? t("forum.unassigned")}
              </Text>
              {p.solutionId && <Text tone="ok">{t("forum.solution")}</Text>}
              {url && <External label={t("forum.external")} url={url} />}
              {p.resolvePending && <Text>{t("forum.pending")}</Text>}
            </View>
          );
        })}
      </View>
    );
  });
  return (
    <>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={editor ? styles.hidden : undefined}
        contentContainerStyle={styles.page}
      >
        <View style={styles.row}>
          <Button
            variant="primary"
            size="sm"
            label={t("forum.new")}
            onPress={() => {
              f.create.reset();
              setEditor("new");
            }}
          />
          <Button
            variant="secondary"
            size="sm"
            label={t("forum.filters") + (chips.length ? ` (${chips.length})` : "")}
            onPress={() => setFilters(true)}
          />
          {f.settings.data.canManage && (
            <Button
              variant="text"
              size="sm"
              label={t("forum.settings")}
              onPress={() => {
                f.save.reset();
                setEditor("settings");
              }}
            />
          )}
        </View>
        <Segmented
          wide
          size="page"
          value={f.board ? "board" : "list"}
          onChange={(v) => f.setBoard(v === "board")}
          items={[
            { key: "list", label: t("forum.list"), icon: "list" },
            { key: "board", label: t("forum.board"), icon: "chart" },
          ]}
        />
        <SearchField
          placeholder={t("forum.search")}
          accessibilityLabel={t("forum.search")}
          value={f.filters.search}
          onChangeText={search}
        />
        <Button
          variant="text"
          size="sm"
          label={`${t("forum.sort")} · ${sorts.find((x) => x.value === f.filters.sort)?.label}`}
          onPress={() =>
            chooseAction(
              t("forum.sort"),
              sorts.map((o) => ({ label: o.label, onPress: () => sort(o.value) })),
              t("common.cancel"),
            )
          }
        />
        {chips.length > 0 && (
          <View style={styles.row}>
            {chips.map((chip) => (
              <Button
                size="sm"
                wrap
                key={chip.label}
                variant="secondary"
                label={`${chip.label} ×`}
                onPress={chip.remove}
              />
            ))}
            <Button size="sm" variant="text" label={t("forum.clear")} onPress={clear} />
          </View>
        )}
        {f.save.isSuccess && (
          <Text tone="ok" accessibilityLiveRegion="polite">
            {t("forum.saved")}
          </Text>
        )}
        {f.board ? (
          <ScrollView horizontal contentContainerStyle={styles.board}>
            {columns}
          </ScrollView>
        ) : (
          columns
        )}
        {f.list.hasNextPage && (
          <Button
            variant="secondary"
            loading={f.list.isFetchingNextPage}
            label={t("forum.more")}
            onPress={() => void f.list.fetchNextPage()}
          />
        )}
      </ScrollView>
      {selected && <Details key={selected.m.id} post={selected} f={f} close={() => setDetails("")} />}
      <Sheet open={filters} onClose={() => setFilters(false)}>
        <SheetBar title={t("forum.filters")} onClose={() => setFilters(false)} />
        <Controls items={fields} />
        <Button variant="text" label={t("forum.clear")} disabled={!chips.length} onPress={clear} />
        <Button variant="primary" label={t("forum.done")} onPress={() => setFilters(false)} />
      </Sheet>
      {editor && <Editor f={f} settings={editor === "settings"} close={() => setEditor(null)} open={open} />}
    </>
  );
}
const styles = StyleSheet.create({
  indicators: { flex: 1 },
  head: { flexDirection: "row", alignItems: "center", gap: 8 },
  page: { padding: 16, gap: 12, paddingBottom: 32 },
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  card: { gap: 8, padding: 12, borderRadius: 16 },
  stack: { gap: 12 },
  board: { gap: 16 },
  lane: { width: 272 },
  hidden: { display: "none" },
});
