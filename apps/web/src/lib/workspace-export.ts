import type { ApiClient } from "@agenteschat/client";
import type { TFunction } from "i18next";
import { fileSaver } from "@/components/artifacts/fileSaver";
import { exportLeftOutLines } from "@/lib/import";

/**
 * Downloads the workspace as a file: its agents, skills, routines and shared memory, never conversations or files.
 * Read whole first, so what it left out (`leftOut`: images, and what didn't fit an import) comes back in the person's
 * words, one line each, as it is saved. No file when the server makes none (`export.too_large`): that error throws.
 */
export async function saveExport(api: ApiClient, orgId: string, t: TFunction): Promise<string[]> {
  const bundle = await api.imports.exportBundle(orgId);
  const url = URL.createObjectURL(new Blob([JSON.stringify(bundle)], { type: "application/json" }));
  try {
    fileSaver.save(url, `agentes-chat-${new Date().toISOString().slice(0, 10)}.json`);
  } finally {
    // Once the browser has taken it: revoked at once, a download may not start.
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return exportLeftOutLines(t, bundle.leftOut);
}
