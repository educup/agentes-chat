import type { ChatRoutineFilter, RoutineEvent } from "@agenteschat/client";
import { useChannels, useChatPreview } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import {
  CHAT_LIMITS,
  chatAuthorOptions,
  chatPreviewInput,
  chatRegexProblem,
  splitEmojis,
  splitWords,
} from "@agenteschat/client/lib/routine-chat";
import { useDeferredValue, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { StyleSheet, TextInput, View } from "react-native";
import { fieldText, GroupedField, GroupedFooter, GroupedHeader, GroupedList, GroupedRow, Text } from "@/ui";
import { useColors, useDirectory, useOrgId } from "../shared/hooks";

type TextKey = "contains" | "startsWith" | "regex" | "emojis";

/**
 * An in-chat trigger's filters on the phone (the web's `ChatRoutineFilters`, ADR 0284): the channels it listens to,
 * whose messages or reactions, the words, a regular expression and whom it mentions, or the emojis; under them, how
 * many times it would have fired over the last week. `onValid`: whether all that's typed is something it takes.
 */
export function ChatFilterFields({
  agentId,
  event,
  value,
  onChange,
  onValid,
}: {
  agentId: string;
  event: RoutineEvent;
  value: ChatRoutineFilter;
  onChange: (next: (x: ChatRoutineFilter) => ChatRoutineFilter) => void;
  onValid: (valid: boolean) => void;
}) {
  const { t } = useTranslation();
  const c = useColors();
  const orgId = useOrgId();
  const dir = useDirectory();
  const channels = (useChannels(orgId).data ?? []).filter((ch) => ch.isMember);
  const members = useMemo(
    () => [...dir.memberById.values()].sort((a, b) => a.name.localeCompare(b.name)),
    [dir.memberById],
  );
  const agents = useMemo(
    () => [...dir.agentById.values()].filter((a) => a.id !== agentId).sort((a, b) => a.name.localeCompare(b.name)),
    [dir.agentById, agentId],
  );
  const reaction = event === "chat.reaction";
  const [text, setText] = useState(() => ({
    contains: value.contains.join(", "),
    startsWith: value.startsWith,
    regex: value.regex,
    emojis: value.emojis.join(" "),
  }));
  const wordsBad = splitWords(text.contains).invalid.length > 0;
  const emojisBad = splitEmojis(text.emojis).invalid.length > 0;
  const regexProblem = chatRegexProblem(value);
  const type = (key: TextKey, typed: string) => {
    const next = { ...text, [key]: typed };
    setText(next);
    onValid(splitWords(next.contains).invalid.length === 0 && splitEmojis(next.emojis).invalid.length === 0);
    onChange((x) =>
      key === "contains"
        ? { ...x, contains: splitWords(typed).valid }
        : key === "emojis"
          ? { ...x, emojis: splitEmojis(typed).valid }
          : { ...x, [key]: typed },
    );
  };
  const toggle = (list: string[], id: string) => (list.includes(id) ? list.filter((v) => v !== id) : [...list, id]);
  const asked = useDeferredValue(chatPreviewInput(agentId, event, value));
  const preview = useChatPreview(orgId, asked);
  const input = [fieldText("callout"), styles.input, { color: c.ink }];
  const field = (key: TextKey, label: string, example: string, error: string | null) => (
    <>
      <GroupedList>
        <GroupedField stacked label={label}>
          <TextInput
            value={text[key]}
            onChangeText={(typed) => type(key, typed)}
            placeholder={example}
            placeholderTextColor={c.faint}
            autoCapitalize="none"
            autoCorrect={false}
            accessibilityLabel={label}
            style={input}
          />
        </GroupedField>
      </GroupedList>
      {error ? (
        <Text variant="footnote" tone="danger" style={styles.error} accessibilityLiveRegion="polite">
          {error}
        </Text>
      ) : example ? (
        <GroupedFooter>{example}</GroupedFooter>
      ) : null}
    </>
  );
  return (
    <>
      <GroupedHeader>{t("routines.chat.channels")}</GroupedHeader>
      <GroupedList>
        {channels.map((ch) => {
          const on = value.channelIds.includes(ch.id);
          return (
            <GroupedRow
              key={ch.id}
              label={`#${ch.name}`}
              toggle={on}
              onPress={() =>
                (on || value.channelIds.length < CHAT_LIMITS.channels) &&
                onChange((x) => ({ ...x, channelIds: toggle(x.channelIds, ch.id) }))
              }
            />
          );
        })}
      </GroupedList>
      <GroupedFooter>{t("routines.chat.channelsHint", { max: CHAT_LIMITS.channels })}</GroupedFooter>
      <GroupedHeader>{t(reaction ? "routines.chat.reactedBy" : "routines.chat.authors")}</GroupedHeader>
      <GroupedList>
        {chatAuthorOptions(value.authors).map((k) => (
          <GroupedRow
            key={k}
            label={t(`routines.chat.author.${k}`)}
            checked={value.authors === k}
            onPress={() => onChange((x) => ({ ...x, authors: k }))}
          />
        ))}
      </GroupedList>
      <GroupedHeader>{t("routines.chat.people")}</GroupedHeader>
      <GroupedList>
        {members.map((m) => (
          <GroupedRow
            key={m.userId}
            label={m.name}
            toggle={value.people.includes(m.userId)}
            onPress={() => onChange((x) => ({ ...x, people: toggle(x.people, m.userId) }))}
          />
        ))}
      </GroupedList>
      <GroupedFooter>{t("routines.chat.peopleHint")}</GroupedFooter>
      {reaction ? (
        <>
          {field(
            "emojis",
            t("routines.chat.emojis"),
            t("routines.chat.emojisExample"),
            emojisBad ? t("routines.chat.emojisInvalid") : null,
          )}
          <View style={styles.gap} />
          <GroupedList>
            <GroupedRow
              label={t("routines.chat.onAgentMessages")}
              labelLines={0}
              toggle={value.onMessagesOf === "own_agent"}
              onPress={() =>
                onChange((x) => ({ ...x, onMessagesOf: x.onMessagesOf === "own_agent" ? "anyone" : "own_agent" }))
              }
            />
          </GroupedList>
        </>
      ) : (
        <>
          <View style={styles.gap} />
          {field(
            "contains",
            t("routines.chat.contains"),
            t("routines.chat.containsExample"),
            wordsBad ? t("routines.chat.wordInvalid", { max: CHAT_LIMITS.wordChars }) : null,
          )}
          <View style={styles.gap} />
          {field("startsWith", t("routines.chat.startsWith"), "", null)}
          <View style={styles.gap} />
          {field(
            "regex",
            t("routines.chat.regex"),
            t("routines.chat.regexExample", { max: CHAT_LIMITS.regexChars }),
            regexProblem ? t(`routines.chat.regexProblem.${regexProblem}`, { max: CHAT_LIMITS.regexChars }) : null,
          )}
          <GroupedHeader>{t("routines.chat.mentions")}</GroupedHeader>
          <GroupedList>
            <GroupedRow
              label={t("routines.chat.mentionsAgent")}
              labelLines={0}
              toggle={value.mentions.ownAgent}
              onPress={() => onChange((x) => ({ ...x, mentions: { ...x.mentions, ownAgent: !x.mentions.ownAgent } }))}
            />
            {members.map((m) => (
              <GroupedRow
                key={m.userId}
                label={m.name}
                toggle={value.mentions.userIds.includes(m.userId)}
                onPress={() =>
                  onChange((x) => ({
                    ...x,
                    mentions: { ...x.mentions, userIds: toggle(x.mentions.userIds, m.userId) },
                  }))
                }
              />
            ))}
            {agents.map((a) => (
              <GroupedRow
                key={a.id}
                label={a.name}
                toggle={value.mentions.agentIds.includes(a.id)}
                onPress={() =>
                  onChange((x) => ({ ...x, mentions: { ...x.mentions, agentIds: toggle(x.mentions.agentIds, a.id) } }))
                }
              />
            ))}
          </GroupedList>
        </>
      )}
      <GroupedFooter>
        {value.authors === "app"
          ? t("routines.chat.appsExcluded")
          : !asked
            ? t("routines.chat.previewNeeds")
            : preview.data
              ? [
                  t("routines.chat.preview", { count: preview.data.count }),
                  preview.data.truncated ? t("routines.chat.previewCapped") : null,
                ]
                  .filter(Boolean)
                  .join(" ")
              : preview.error
                ? errorText(t, preview.error)
                : t("routines.chat.previewLoading")}
      </GroupedFooter>
    </>
  );
}

const styles = StyleSheet.create({
  gap: { height: 8 },
  input: { paddingVertical: 4, paddingHorizontal: 0 },
  error: { paddingTop: 8, paddingHorizontal: 16 },
});
