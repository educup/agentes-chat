import { useSyncExternalStore } from "react";
import { Platform } from "react-native";
import type { TourWords } from "./art";
import { PERMISSION_KINDS, type PermissionKind, photosAsked } from "./logic";
import type { ArrivalAgent, ArrivalPerson } from "./parts";

/*
 * Measuring builds only: the welcome's sheets on stand-in words (`app/preview/arrival`), so a script can picture each
 * one on a real system with no server. The walk moves the open sheet's page through this store, as Next and each
 * answered question move them in the app.
 */

export const PREVIEW_LEAD: ArrivalAgent = {
  id: "preview-lead",
  name: "Iara",
  look: { id: "preview-lead", color: "violet", eyes: "happy", accessory: "bow" },
};

export const PREVIEW_HAND: ArrivalAgent = {
  id: "preview-hand",
  name: "Lodi",
  look: { id: "preview-hand", color: "sky", eyes: "round", accessory: "headset" },
};

export const PREVIEW_PERSON: ArrivalPerson = { name: "Ana Souza", photo: null };

export const PREVIEW_WORDS: TourWords = {
  org: "Acme",
  first: "Ana",
  personal: false,
  lead: PREVIEW_LEAD,
  hand: PREVIEW_HAND,
};

/** The stand-in plan's name, as the billing service would write it. */
export const PREVIEW_PLAN = "Equipe";

/** The questions this system asks, as `permissionPages` reads them for a phone that never answered one. */
export const PREVIEW_KINDS: readonly PermissionKind[] = PERMISSION_KINDS.filter(
  (kind) => kind !== "photos" || photosAsked(Platform.OS),
);

interface PreviewPage {
  /** The question in view on the permissions sheet. */
  kind: PermissionKind;
  /** The tour's page in view (from 0). */
  page: number;
}

let state: PreviewPage = { kind: "mic", page: 0 };
const listeners = new Set<() => void>();

export function setPreviewPage(next: Partial<PreviewPage>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const usePreviewPage = (): PreviewPage => useSyncExternalStore(subscribe, () => state);
