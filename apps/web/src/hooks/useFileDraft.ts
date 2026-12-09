import { useCallback, useSyncExternalStore } from "react";
import { objectUrls } from "@/components/artifacts/FileView";
import type { PendingFile } from "./useComposerFiles";

/**
 * The files waiting in each conversation's composer (a pasted picture, an attached PDF), kept in this tab's memory by
 * person and conversation (`draftKeyOf`): switching conversations and coming back finds them, an upload still going
 * included (it lands in its own conversation's box, wherever the person is).
 * A picture's thumbnail (an object URL) lives as long as the file waits there. Not written to storage: a reload
 * starts without them (the uploads are in the Drive).
 */
const kept = new Map<string, PendingFile[]>();
const listeners = new Map<string, Set<() => void>>();
const NONE: PendingFile[] = [];

function write(name: string, value: PendingFile[]) {
  const before = kept.get(name) ?? NONE;
  if (value === before) return;
  // A thumbnail goes with its file (sent, removed, the box emptied).
  const now = new Set(value.map((f) => f.preview));
  for (const f of before) if (f.preview && !now.has(f.preview)) objectUrls.revoke(f.preview);
  if (value.length > 0) kept.set(name, value);
  else kept.delete(name);
  for (const l of listeners.get(name) ?? []) l();
}

/** Forgets every waiting file (signing out, tests). */
export function forgetFileDrafts() {
  for (const [name] of kept) write(name, NONE);
}

/** Updates one conversation's waiting files, wherever the person is now (an upload finishing after they left). */
export type SetFileDraft = (next: PendingFile[] | ((old: PendingFile[]) => PendingFile[])) => void;

export function useFileDraft(userId: string, key: string) {
  const name = `${userId}:${key}`;
  const subscribe = useCallback(
    (changed: () => void) => {
      let set = listeners.get(name);
      if (!set) {
        set = new Set();
        listeners.set(name, set);
      }
      set.add(changed);
      return () => {
        set.delete(changed);
        if (set.size === 0) listeners.delete(name);
      };
    },
    [name],
  );
  const read = useCallback(() => kept.get(name) ?? NONE, [name]);
  const files = useSyncExternalStore(subscribe, read, read);
  const set: SetFileDraft = useCallback(
    (next) => write(name, typeof next === "function" ? next(kept.get(name) ?? NONE) : next),
    [name],
  );
  return [files, set] as const;
}
