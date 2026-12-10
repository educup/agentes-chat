import { type AgentsBulkResult, undoToasts } from "@agenteschat/client/lib/agents-bulk";
import { errorText } from "@agenteschat/client/lib/errors";
import { namesText } from "@agenteschat/client/lib/format";
import { useTranslation } from "react-i18next";
import { useToast } from "@/ui";
import { useDirectory } from "../shared/hooks";

/** Names in a sentence: the first three, then "e mais N". */
const SHOWN_NAMES = 3;

/**
 * Toasts for a change to many agents (the web's `bulk-toast`): the agents' names, the ones a change didn't reach with
 * why, and the toast's Desfazer, which puts every one back and says how it went.
 */
export function useBulkToast() {
  const { t, i18n } = useTranslation();
  const toast = useToast();
  const dir = useDirectory();
  const names = (ids: readonly string[]) =>
    namesText(
      t,
      ids.map((id) => dir.liveAgentName(id) ?? ""),
      SHOWN_NAMES,
    );
  const failed = (ids: readonly string[], error: unknown, key: "failed" | "undoFailed" | "undoPartial") =>
    toast({
      title: t(`team.list.bulk.${key}`, { count: ids.length, names: names(ids) }),
      ...(error ? { subtitle: errorText(t, error, i18n.language) } : {}),
      icon: "x",
    });
  return {
    names,
    failed: (ids: readonly string[], error: unknown) => failed(ids, error, "failed"),
    /** `undone`: what it says when every agent came back (default: all as it was). */
    undo: (
      run: () => Promise<AgentsBulkResult>,
      undone: (done: string[]) => string = () => t("team.list.bulk.undone"),
    ) => ({
      label: t("agentGroups.undo"),
      onPress: () =>
        void run().then(
          (r) => {
            for (const { key, ids, error } of undoToasts(r)) {
              if (key === "undone") toast({ title: undone(ids), icon: "undo" });
              else if (key === "undoneSome")
                toast({
                  title: t("team.list.bulk.undoneSome", { count: ids.length, names: names(ids) }),
                  icon: "undo",
                });
              else failed(ids, error, key);
            }
          },
          (e) => toast({ title: errorText(t, e, i18n.language), icon: "x" }),
        ),
    }),
  };
}
