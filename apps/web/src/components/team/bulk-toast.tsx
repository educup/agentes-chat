import { type AgentsBulkResult, undoToasts } from "@agenteschat/client/lib/agents-bulk";
import { errorText } from "@agenteschat/client/lib/errors";
import { namesText } from "@agenteschat/client/lib/format";
import { useTranslation } from "react-i18next";
import { useOrg } from "@/components/org-context";
import { useDirectory } from "@/hooks/useDirectory";
import { useToast } from "@/lib/toast";

/** Names in a sentence: the first three, then "e mais N". */
const SHOWN_NAMES = 3;

/**
 * Toasts for a change to many agents: what changed with one Desfazer (`undo`: puts every one back; null, nothing to
 * undo), the agents it didn't reach with why, and how Desfazer went.
 */
export function useUndoToast() {
  const { t, i18n } = useTranslation();
  const { org } = useOrg();
  const dir = useDirectory(org.id);
  const toast = useToast();
  const names = (ids: readonly string[]) =>
    namesText(
      t,
      ids.map((id) => dir.liveAgentName(id) ?? ""),
      SHOWN_NAMES,
    );
  const failed = (ids: readonly string[], error: unknown, key: "failed" | "undoFailed" | "undoPartial") =>
    toast.show(
      t(`team.list.bulk.${key}`, { count: ids.length, names: names(ids) }),
      "error",
      undefined,
      error ? errorText(t, error, i18n.language) : undefined,
    );
  /** `undone`: what Desfazer says when every agent came back (default: all as it was). */
  const show = (
    text: string,
    undo: (() => Promise<AgentsBulkResult>) | null,
    undone: (done: string[]) => string = () => t("team.list.bulk.undone"),
  ) =>
    toast.show(
      text,
      "success",
      undo
        ? {
            label: t("agentGroups.undo"),
            run: () =>
              void undo().then(
                (r) => {
                  for (const { key, ids, error } of undoToasts(r)) {
                    if (key === "undone") toast.show(undone(ids));
                    else if (key === "undoneSome")
                      toast.show(t("team.list.bulk.undoneSome", { count: ids.length, names: names(ids) }));
                    else failed(ids, error, key);
                  }
                },
                (e) => toast.show(errorText(t, e, i18n.language), "error"),
              ),
          }
        : undefined,
    );
  return Object.assign(show, {
    failed: (ids: readonly string[], error: unknown) => failed(ids, error, "failed"),
    names,
  });
}
