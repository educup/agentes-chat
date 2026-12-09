import type { ArtifactRef } from "@agenteschat/client";
import type { IconName } from "@agenteschat/ui";
import { useCallback, useSyncExternalStore } from "react";
import { objectUrls } from "@/components/artifacts/FileView";
export interface PendingFile {
  key: string;
  name: string;
  icon: IconName;
  size: number;
  preview?: string;
  status: "uploading" | "done" | "failed";
  progress?: number;
  ref?: ArtifactRef;
  upload?: AbortController;
}

const MAX_TAB_FILES = 20;
const MAX_TAB_UPLOAD_BYTES = 100 * 1024 * 1024;
const THUMB_EDGE = 128;
const THUMB_BYTES = 48 * 1024;

/** Decode the image only to produce a small preview. Never retain the original in an object URL. */
export async function draftThumbnail(file: File, signal: AbortSignal): Promise<string | null> {
  if (signal.aborted || typeof createImageBitmap !== "function") return null;
  try {
    const bitmap = await createImageBitmap(file);
    const canvas = document.createElement("canvas");
    try {
      if (signal.aborted) return null;
      const scale = Math.min(1, THUMB_EDGE / Math.max(bitmap.width, bitmap.height));
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      const context = canvas.getContext("2d");
      if (!context) return null;
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    } finally {
      bitmap.close();
    }
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/webp", 0.7));
    return blob && blob.size <= THUMB_BYTES && !signal.aborted ? objectUrls.create(blob) : null;
  } catch {
    return null;
  }
}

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
  if (value.length > 0) kept.set(name, value);
  else kept.delete(name);
  const now = new Map(value.map((f) => [f.key, f]));
  for (const f of before) {
    const current = now.get(f.key);
    if (f.preview && f.preview !== current?.preview) objectUrls.revoke(f.preview);
    if (!current) f.upload?.abort();
  }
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
  const add = useCallback(
    (file: PendingFile, perDraft: number) => {
      const current = kept.get(name) ?? NONE;
      if (current.length >= perDraft) return "draft_full";
      let count = 0;
      let uploading = 0;
      for (const draft of kept.values()) {
        count += draft.length;
        for (const pending of draft) if (pending.status === "uploading") uploading += pending.size;
      }
      if (count >= MAX_TAB_FILES || uploading + (file.status === "uploading" ? file.size : 0) > MAX_TAB_UPLOAD_BYTES)
        return "tab_full";
      write(name, [...current, file]);
      return "added";
    },
    [name],
  );
  return [files, set, add] as const;
}
