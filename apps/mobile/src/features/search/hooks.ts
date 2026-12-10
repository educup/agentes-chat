import { useChannels, useDms, useMembers } from "@agenteschat/client";
import type { SearchDirectory } from "@agenteschat/client/lib/search-filters";
import { useMemo, useSyncExternalStore } from "react";
import { readValue, writeValue } from "@/lib/storage";
import { useDirectory, useMeId, useOrgId } from "../shared/hooks";

/** Who and where a search's filters can name (ADR 0123): the workspace's people and agents, my channels and DMs. */
export function useSearchDirectory(): SearchDirectory {
  const orgId = useOrgId();
  const viewerId = useMeId();
  const dir = useDirectory();
  const members = useMembers(orgId);
  const channels = useChannels(orgId);
  const dms = useDms(orgId);
  return useMemo<SearchDirectory>(
    () => ({
      viewerId,
      actors: [
        ...(members.data ?? []).map((m) => ({ type: "person" as const, id: m.userId, name: m.name, handle: m.handle })),
        ...dir.agents.map((a) => ({
          type: "agent" as const,
          id: a.id,
          name: a.name,
          handle: a.handle,
          ...(a.scope === "personal" ? { personalOwnerId: a.ownerUserId ?? null } : {}),
        })),
      ],
      places: [
        ...(channels.data ?? []).filter((c) => c.isMember).map((c) => ({ id: c.id, name: c.name })),
        ...(dms.data ?? []).map((d) => ({ id: d.channelId, name: d.with.name, dm: true })),
      ],
    }),
    [members.data, dir.agents, channels.data, dms.data, viewerId],
  );
}

/**
 * The stored recent searches, one copy per stored value for every search on the phone (each tab root's toolbar
 * search, the search tab, a conversation's search): what one remembers, the others see, and none writes over another.
 */
const recentStores = new Map<string, { byKey: Record<string, string[]>; read: boolean; listeners: Set<() => void> }>();

function recentStore(name: string) {
  let store = recentStores.get(name);
  if (!store) {
    const made = { byKey: {} as Record<string, string[]>, read: false, listeners: new Set<() => void>() };
    recentStores.set(name, made);
    void readValue(name).then((v) => {
      try {
        const parsed = JSON.parse(v ?? "{}");
        if (parsed && typeof parsed === "object") made.byKey = { ...parsed, ...made.byKey };
      } catch {
        // Nothing kept.
      }
      made.read = true;
      for (const l of [...made.listeners]) l();
    });
    store = made;
  }
  return store;
}

/** This phone's recent searches kept under `key` in the stored value `name` (JSON by key), and their setter. */
export function useRecentSearches(name: string, key: string) {
  const store = recentStore(name);
  const byKey = useSyncExternalStore(
    (listener) => {
      store.listeners.add(listener);
      return () => {
        store.listeners.delete(listener);
      };
    },
    () => store.byKey,
  );
  const save = (list: string[]) => {
    store.byKey = { ...store.byKey, [key]: list };
    void writeValue(name, JSON.stringify(store.byKey));
    for (const l of [...store.listeners]) l();
  };
  return [byKey[key] ?? [], save] as const;
}
