import { type AgentBrainInput, type BrainKind, type BrainScope, keys, useApi } from "@agenteschat/client";
import {
  EFFORT_UNAVAILABLE,
  type EffortChoice,
  type EffortLevel,
  effortChoiceOf,
  effortChoices,
  effortTextOf,
  effortToSave,
  type ModelEfforts,
} from "@agenteschat/client/lib/brain-advanced";
import { AUTO } from "@agenteschat/client/lib/providers";
import { useQueryClient } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/providers/org";
import { GroupedRow, useToast } from "@/ui";
import { pickOne } from "../shared/PickerSheet";

/**
 * Esforço, the same control in every place that sets it (the one AI choice, the model list's dock, the advanced
 * screen), as the web's select: one row at one height whatever the model takes, opening its choices in the app's
 * sheet. The model's own default is available on a key or Codex. An automatic model leaves it read-only.
 * What the choice means is behind its ⓘ.
 */
export function EffortRow({
  value,
  onChange,
  levels,
  kind,
  autoModel = false,
  disabled = false,
}: {
  /** As stored: a level, `auto`, or null. */
  value: string | null | undefined;
  onChange: (effort: EffortLevel | typeof AUTO | null) => void;
  /** The levels the model takes (`effortLevelsFor`), lowest first. */
  levels: ModelEfforts;
  kind?: BrainKind | undefined;
  autoModel?: boolean;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const label = t("agentPage.work.brain.effort");
  const choices = effortChoices(kind, autoModel, levels, value);
  const shown = effortChoiceOf(kind, autoModel, levels, value);
  const name = (c: EffortChoice | null) => t(`agentPage.work.brain.efforts.${c || "none"}`);
  const unavailable = shown === EFFORT_UNAVAILABLE;
  const help = unavailable
    ? undefined
    : shown === AUTO && !autoModel
      ? t("aiChoice.autoEffort")
      : t(`agentPage.work.brain.effortText.${shown === AUTO ? "auto" : effortTextOf(kind, shown || null)}`);
  const open = async () => {
    const picked = await pickOne({
      title: label,
      options: choices.map((c) => ({ key: c || NONE, label: name(c) })),
      value: unavailable || shown === null ? null : shown || NONE,
      lit: true,
    });
    if (picked === null) return;
    const c = (picked === NONE ? "" : picked) as EffortChoice;
    // Against what shows: a stored level the model doesn't take shows as the one under it, which then saves.
    if (c !== shown) onChange(effortToSave(c, kind));
  };
  return (
    <GroupedRow
      label={label}
      value={unavailable ? t("brain.foot.unavailable") : name(shown)}
      {...(help ? { hint: { name: t("common.about", { label }), text: help } } : {})}
      menu
      disabled={disabled || (choices.length < 2 && !unavailable)}
      onPress={() => void open()}
    />
  );
}

/** The sheet's key for the model's own default (`""` is no key). */
const NONE = "none";

/**
 * Esforço's choice, saved as it is picked: it shows at once while the server answers, and a change made in the
 * meantime goes next, so the last one wins. Only a failure speaks.
 */
export const useEffortChoice = (agentId: string, saved: string | null | undefined, scope?: BrainScope) =>
  useBrainChoice<string | null>(agentId, saved ?? null, (effort) => ({ effort: effort as EffortLevel | null }), scope);

/**
 * One choice of the agent's brain that shows at once and saves in the background: the last one wins, and a save that
 * fails goes back to what is saved and says so. `scope`: which of the right hand's two AIs (its own cache entry).
 */
export function useBrainChoice<V>(agentId: string, saved: V, input: (value: V) => AgentBrainInput, scope?: BrainScope) {
  const { t } = useTranslation();
  const { orgId } = useOrg();
  const api = useApi();
  const qc = useQueryClient();
  const toast = useToast();
  const [draft, setDraft] = useState<{ value: V } | null>(null);
  const sending = useRef(false);
  const next = useRef<{ value: V } | null>(null);
  const send = async (value: V) => {
    sending.current = true;
    try {
      qc.setQueryData(
        scope ? [...keys.agentBrain(orgId, agentId), scope] : keys.agentBrain(orgId, agentId),
        await api.agents.setBrain(orgId, agentId, { ...(scope ? { scope } : {}), ...input(value) }),
      );
    } catch {
      toast({ title: t("agentPage.work.failed"), icon: "x" });
    }
    sending.current = false;
    const queued = next.current;
    next.current = null;
    if (queued !== null) return void send(queued.value);
    setDraft(null);
    for (const key of [keys.agentBrain(orgId, agentId), keys.agents(orgId)])
      void qc.invalidateQueries({ queryKey: key });
  };
  const change = (value: V) => {
    const pending = { value };
    setDraft(pending);
    if (sending.current) next.current = pending;
    else void send(value);
  };
  return { value: draft ? draft.value : saved, change };
}
