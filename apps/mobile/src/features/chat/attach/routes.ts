/**
 * Where a pick in the attachment panel's menu goes (pure: tested). The panel grows into the photos or the camera only
 * when it has something to show there, and it never asks for access while it is up: with the keyboard up it lives in
 * the keyboard's own window, over everything the app presents, the list of photos the system opens after "Limit
 * Access…" included.
 */

/** A permission as the system answers it (`expo-media-library`, `expo-camera`). */
export interface Access {
  granted: boolean;
  canAskAgain: boolean;
  /** The photos: all of them, or only those the person chose. */
  accessPrivileges?: "all" | "limited" | "none";
}

/**
 * The library as the panel knows it: not read yet (`unknown`), access never asked (`ask`) or refused (`off`), being
 * read (`loading`), nothing it may show (`empty`: no photos, or limited access to none), or photos to show.
 */
export type LibraryStatus = "unknown" | "ask" | "off" | "loading" | "empty" | "ready";

/**
 * A permission as the panel reads it; `accessPrivileges` is the system's answer for the photos, which the type leaves
 * out.
 */
export function accessOf(
  permission: { granted: boolean; canAskAgain: boolean; accessPrivileges?: unknown } | null,
): Access | null {
  if (!permission) return null;
  const privileges = permission.accessPrivileges;
  return {
    granted: permission.granted,
    canAskAgain: permission.canAskAgain,
    ...(privileges === "all" || privileges === "limited" || privileges === "none"
      ? { accessPrivileges: privileges }
      : {}),
  };
}

export const readable = (access: Access) => access.granted || access.accessPrivileges === "limited";

/** `photos`: how many the library gave (null while it is read). */
export function libraryStatus(access: Access | null, photos: number | null): LibraryStatus {
  if (!access) return "unknown";
  if (!readable(access)) return access.canAskAgain ? "ask" : "off";
  if (photos === null) return "loading";
  return photos > 0 ? "ready" : "empty";
}

/**
 * - `sheet`: the panel grows into it.
 * - `ask`: the panel goes back into the "+" and the system asks (`AccessAnswer`).
 * - `fallback`: the panel goes and the "+"'s own way takes over: the system's picker for the photos (it needs no
 *   access, and shows the whole library when access is limited to none), the camera's own question and its way to
 *   Settings for the camera.
 * - `wait`: the answer is still being read; the pick goes once it is in.
 * - `full`: the message takes no more files; the panel goes and the "+"'s own way says so.
 */
export type PanelRoute = "sheet" | "ask" | "fallback" | "wait" | "full";

export function photosRoute(status: LibraryStatus, room: number): PanelRoute {
  if (room <= 0) return "full";
  switch (status) {
    case "ready":
      return "sheet";
    case "ask":
      return "ask";
    case "off":
    case "empty":
      return "fallback";
    default:
      return "wait";
  }
}

export function cameraRoute(access: Access | null, room: number): PanelRoute {
  if (room <= 0) return "full";
  if (!access) return "wait";
  if (access.granted) return "sheet";
  return access.canAskAgain ? "ask" : "fallback";
}

/**
 * What the person answered when asked, and what follows:
 * - `all`: the panel grows again, straight into the sheet.
 * - `limited`: nothing more: the system may still be showing its list of photos to choose from, and the panel would
 *   come up over it. The next Photos shows the ones chosen.
 * - `denied`: nothing more, the keyboard back if it was up. The next pick takes the fallback.
 */
export type AccessAnswer = "all" | "limited" | "denied";

export function answerOf(access: Access): AccessAnswer {
  if (!readable(access)) return "denied";
  return access.accessPrivileges === "limited" ? "limited" : "all";
}
