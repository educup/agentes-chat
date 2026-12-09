import type { OrgSummary } from "@agenteschat/client";
import { Image } from "expo-image";
import { useEffect } from "react";
import { workspacesLeft } from "./image-cache";

/** The workspaces the memory's images were kept for, across the app's life (a provider mounted again included). */
const left = workspacesLeft();

/**
 * Empties expo-image's memory of agents' images (ADR 0282) when the person leaves a workspace or is removed from it,
 * the last one too. Run by the org provider, which stays mounted when no screen (and no image) is left to draw.
 */
export function useForgetLeftWorkspaces(organizations: readonly OrgSummary[] | undefined) {
  const ids = organizations?.map((o) => o.id).join(",");
  useEffect(() => {
    if (left(ids === undefined ? undefined : ids ? ids.split(",") : [])) void Image.clearMemoryCache();
  }, [ids]);
}
