import type { IconName } from "@/ui/Icon";
import type { PlusPick } from "../sheets";

/** A row of the "+"'s menu (pure: tested). */
export interface MenuRow {
  pick: PlusPick;
  icon: IconName;
  label:
    | "mobile.plus.camera"
    | "mobile.plus.photos"
    | "mobile.plus.file"
    | "mobile.plus.paste"
    | "mobile.plus.media"
    | "mobile.plus.summary"
    | "mobile.plus.remind";
}

/** What the conversation has to offer beyond the files. */
export interface MenuOffer {
  /** A picture is on the clipboard. */
  paste: boolean;
  /** The workspace has GIFs and stickers. */
  media: boolean;
}

/**
 * The "+"'s menu, in the order of its sheet on Android (`PlusActions`): what goes in the message first, Paste only
 * while a picture is copied, GIFs where the workspace has them, then the conversation's own actions.
 */
export function menuRows({ paste, media }: MenuOffer): MenuRow[] {
  return [
    { pick: "camera", icon: "camera", label: "mobile.plus.camera" },
    { pick: "photos", icon: "image", label: "mobile.plus.photos" },
    { pick: "file", icon: "file", label: "mobile.plus.file" },
    ...(paste ? [{ pick: "paste", icon: "paste", label: "mobile.plus.paste" } as const] : []),
    ...(media ? [{ pick: "media", icon: "sticker", label: "mobile.plus.media" } as const] : []),
    { pick: "summary", icon: "sparkle", label: "mobile.plus.summary" },
    { pick: "remind", icon: "clock", label: "mobile.plus.remind" },
  ];
}

/** The picks the panel shows itself (it grows into them); every other one closes it first. */
export const opensInPanel = (pick: PlusPick): pick is "camera" | "photos" => pick === "camera" || pick === "photos";
