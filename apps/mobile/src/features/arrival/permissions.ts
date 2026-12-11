import { getRecordingPermissionsAsync, requestRecordingPermissionsAsync } from "expo-audio";
import * as Location from "expo-location";
import { getPermissionsAsync, requestPermissionsAsync } from "expo-media-library";
import { Platform } from "react-native";
import { whenActive } from "@/features/chat/attach/ask";
import { readValueSync, STORED, writeValueSync } from "@/lib/storage";
import { type PermissionKind, permissionPages, type SystemAnswer } from "./logic";

/*
 * The system's three questions the welcome asks ahead (ADR 0264's addendum): the microphone for voice messages, the
 * photos for the attach panel's library, the location for an agent's request. Read and asked through the same modules
 * the app uses them with (expo-audio, expo-media-library, expo-location), so the answer is the one those screens read.
 */

interface Answered {
  status?: string;
  granted?: boolean;
}

const answerOf = (p: Answered | null | undefined): SystemAnswer =>
  p?.granted ? "granted" : p?.status === "undetermined" ? "undetermined" : "denied";

/** A read that fails (a module missing from an old build) counts as answered: nothing is asked then. */
const quietly = async (read: () => Promise<Answered>): Promise<SystemAnswer> => {
  try {
    return answerOf(await read());
  } catch {
    return "denied";
  }
};

/** What the system says of each question now. */
export async function readAnswers(): Promise<Record<PermissionKind, SystemAnswer>> {
  const [mic, photos, location] = await Promise.all([
    quietly(getRecordingPermissionsAsync),
    quietly(() => getPermissionsAsync(false, ["photo"])),
    quietly(Location.getForegroundPermissionsAsync),
  ]);
  return { mic, photos, location };
}

const shown = (): string[] => {
  try {
    const v: unknown = JSON.parse(readValueSync(STORED.permissionPages) ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** A question had its page: never again on this phone, whatever the answer (or none, the sheet put away). */
export function markPermissionShown(kind: PermissionKind): void {
  const list = shown();
  if (!list.includes(kind)) writeValueSync(STORED.permissionPages, JSON.stringify([...list, kind]));
}

/** The pages the welcome shows on this phone now (`permissionPages`). */
export async function pendingPermissions(): Promise<PermissionKind[]> {
  return permissionPages({ answers: await readAnswers(), shown: shown(), os: Platform.OS });
}

/**
 * The system's own question, after the page's Continue: whatever the answer, the welcome goes on once the app is in
 * front again (the system's alert takes it out of front while it shows).
 */
export async function askPermission(kind: PermissionKind): Promise<void> {
  markPermissionShown(kind);
  try {
    if (kind === "mic") await requestRecordingPermissionsAsync();
    else if (kind === "photos") await requestPermissionsAsync(false, ["photo"]);
    else await Location.requestForegroundPermissionsAsync();
  } catch {
    // An ask the system refused to show is an answer too: the next page comes.
  }
  await whenActive();
}
