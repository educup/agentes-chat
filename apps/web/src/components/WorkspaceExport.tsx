import { useApi } from "@agenteschat/client";
import { errorText } from "@agenteschat/client/lib/errors";
import { Alert } from "@agenteschat/ui";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { saveExport } from "@/lib/workspace-export";

/**
 * The workspace's export as a file (Importar e exportar, and the dialog that deletes the workspace): `save` reads it
 * whole and saves it; `lines` is what it left out, said at once; `error`, why no file was made.
 */
export function useWorkspaceExport(orgId: string) {
  const api = useApi();
  const { t } = useTranslation();
  const run = useMutation({ mutationFn: () => saveExport(api, orgId, t), meta: { silent: true } });
  return {
    save: () => run.mutate(),
    reset: run.reset,
    pending: run.isPending,
    lines: run.data ?? [],
    error: run.error,
  };
}

export type WorkspaceExport = ReturnType<typeof useWorkspaceExport>;

/** What the export just saved left out, or why it saved nothing: right where it was asked for, before anything else. */
export function ExportOutcome({ exp }: { exp: WorkspaceExport }) {
  const { t, i18n } = useTranslation();
  if (exp.error) return <Alert>{errorText(t, exp.error, i18n.language)}</Alert>;
  return exp.lines.map((line) => (
    <Alert key={line} tone="neutral" icon="image" iconTone="warn">
      {line}
    </Alert>
  ));
}
