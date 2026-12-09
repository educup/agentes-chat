import type { ChatAuthorKind, ChatRoutineFilter, RoutineEvent } from "@agenteschat/client";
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
import { Checkbox, Field, Input, Select } from "@agenteschat/ui";
import { useDeferredValue } from "react";
import { useTranslation } from "react-i18next";
import { AddressList } from "@/components/AddressList";
import { PeoplePicker, type PickKey } from "@/components/MemberPicker";

/**
 * An in-chat trigger's filters, under its event (ADR 0284): the channels it listens to, whose messages or reactions,
 * and for a message its words, a regular expression and whom it mentions; for a reaction its emojis. Under them, how
 * many times it would have fired over the last week.
 */
export function ChatRoutineFilters({
  orgId,
  agentId,
  event,
  value,
  onChange,
}: {
  orgId: string;
  agentId: string;
  event: RoutineEvent;
  value: ChatRoutineFilter;
  onChange: (value: ChatRoutineFilter) => void;
}) {
  const { t } = useTranslation();
  const set = (patch: Partial<ChatRoutineFilter>) => onChange({ ...value, ...patch });
  const channels = (useChannels(orgId).data ?? []).filter((c) => c.isMember);
  const reaction = event === "chat.reaction";
  const regexProblem = chatRegexProblem(value);
  const people = new Set(value.people.map((id) => `person:${id}` as PickKey));
  const mentioned = new Set<PickKey>([
    ...value.mentions.userIds.map((id) => `person:${id}` as PickKey),
    ...value.mentions.agentIds.map((id) => `agent:${id}` as PickKey),
  ]);
  const pickMentions = (next: Set<PickKey>) => {
    const keys = [...next];
    set({
      mentions: {
        ...value.mentions,
        userIds: keys.filter((k) => k.startsWith("person:")).map((k) => k.slice("person:".length)),
        agentIds: keys.filter((k) => k.startsWith("agent:")).map((k) => k.slice("agent:".length)),
      },
    });
  };
  const toggleChannel = (id: string, on: boolean) =>
    set({ channelIds: on ? [...value.channelIds, id] : value.channelIds.filter((c) => c !== id) });
  // The count waits for the typing to settle: each change of a word asks again.
  const asked = useDeferredValue(chatPreviewInput(agentId, event, value));
  const preview = useChatPreview(orgId, asked);
  return (
    <div className="routine-email">
      <span className="ac-eyebrow">{t("routines.chat.title")}</span>
      <Field
        label={t("routines.chat.channels")}
        id="nr-chat-channels"
        group
        example={t("routines.chat.channelsHint", { max: CHAT_LIMITS.channels })}
      >
        {/* biome-ignore lint/a11y/useSemanticElements: checkbox rows under the kit Field's label, which names them */}
        <div className="routine-chat__channels" role="group" aria-labelledby="nr-chat-channels-label">
          {channels.map((c) => (
            <label key={c.id} htmlFor={`nr-chat-ch-${c.id}`} className="scope-row">
              <Checkbox
                id={`nr-chat-ch-${c.id}`}
                checked={value.channelIds.includes(c.id)}
                disabled={!value.channelIds.includes(c.id) && value.channelIds.length >= CHAT_LIMITS.channels}
                onCheckedChange={(on) => toggleChannel(c.id, on)}
              />
              <span className="scope-row__text">#{c.name}</span>
            </label>
          ))}
        </div>
      </Field>
      <Field label={t(reaction ? "routines.chat.reactedBy" : "routines.chat.authors")} id="nr-chat-authors">
        <Select
          value={value.authors}
          onValueChange={(v) => set({ authors: v as ChatAuthorKind })}
          options={chatAuthorOptions(value.authors).map((k) => ({ value: k, label: t(`routines.chat.author.${k}`) }))}
        />
      </Field>
      <PeoplePicker
        label={t("routines.chat.people")}
        searchLabel={t("routines.chat.peopleSearch")}
        hint={t("routines.chat.peopleHint")}
        emptyText={(q) => t("newChannel.membersEmpty", { q })}
        selected={people}
        onChange={(next) => set({ people: [...next].map((k) => k.slice("person:".length)) })}
        me
        agents={false}
      />
      {reaction ? (
        <>
          <AddressList
            id="nr-chat-emojis"
            label={t("routines.chat.emojis")}
            example={t("routines.chat.emojisExample")}
            values={value.emojis}
            onChange={(emojis) => set({ emojis })}
            split={splitEmojis}
            inputMode="text"
            placeholder="👍"
            invalidText={t("routines.chat.emojisInvalid")}
          />
          <label htmlFor="nr-chat-own" className="scope-row">
            <Checkbox
              id="nr-chat-own"
              checked={value.onMessagesOf === "own_agent"}
              onCheckedChange={(on) => set({ onMessagesOf: on ? "own_agent" : "anyone" })}
            />
            <span className="scope-row__text">{t("routines.chat.onAgentMessages")}</span>
          </label>
        </>
      ) : (
        <>
          <AddressList
            id="nr-chat-words"
            label={t("routines.chat.contains")}
            example={t("routines.chat.containsExample")}
            values={value.contains}
            onChange={(contains) => set({ contains })}
            split={splitWords}
            inputMode="text"
            placeholder={t("routines.chat.containsPlaceholder")}
            invalidText={t("routines.chat.wordInvalid", { max: CHAT_LIMITS.wordChars })}
          />
          <Field label={t("routines.chat.startsWith")} id="nr-chat-starts">
            <Input
              value={value.startsWith}
              maxLength={CHAT_LIMITS.wordChars}
              onChange={(e) => set({ startsWith: e.target.value })}
            />
          </Field>
          <Field
            label={t("routines.chat.regex")}
            id="nr-chat-regex"
            example={t("routines.chat.regexExample", { max: CHAT_LIMITS.regexChars })}
            error={
              regexProblem
                ? t(`routines.chat.regexProblem.${regexProblem}`, { max: CHAT_LIMITS.regexChars })
                : undefined
            }
          >
            <Input
              value={value.regex}
              maxLength={CHAT_LIMITS.regexChars + 1}
              spellCheck={false}
              onChange={(e) => set({ regex: e.target.value })}
            />
          </Field>
          <PeoplePicker
            label={t("routines.chat.mentions")}
            searchLabel={t("routines.chat.mentionsSearch")}
            emptyText={(q) => t("newChannel.membersEmpty", { q })}
            selected={mentioned}
            onChange={pickMentions}
            me
          />
          <label htmlFor="nr-chat-me" className="scope-row">
            <Checkbox
              id="nr-chat-me"
              checked={value.mentions.ownAgent}
              onCheckedChange={(ownAgent) => set({ mentions: { ...value.mentions, ownAgent } })}
            />
            <span className="scope-row__text">{t("routines.chat.mentionsAgent")}</span>
          </label>
        </>
      )}
      <p className="routine-note small" role="status">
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
      </p>
    </div>
  );
}
