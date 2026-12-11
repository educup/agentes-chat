/**
 * A photo picked from the library in the attachment panel, as a file (pure: tested). It waits in the field as the
 * library's own address (`ph://…`, drawn by the image view at once) and goes up as a file made from its original at
 * send (`readyToUpload`): the library keeps HEIC, which browsers don't show, and a file made again carries no location.
 */

/** The library's address for a photo. */
export const isLibraryUri = (uri: string) => uri.startsWith("ph://");

/** The longest side a photo goes up at: a 48 MP original is decoded smaller, a 12 MP one goes as it is. */
export const LIBRARY_MAX_SIDE = 4096;

/** The JPEG's quality: the camera's own (`launchCameraAsync`). */
export const UPLOAD_QUALITY = 0.8;

/**
 * What a library photo goes up as, by its original's extension: a GIF as it is (made again, it would lose its
 * frames), a PNG as a PNG (its transparency, a screenshot's sharp words), anything else (HEIC, JPEG…) as a JPEG.
 */
export type UploadFormat = "gif" | "png" | "jpeg";

export const UPLOAD_TYPE: Record<UploadFormat, string> = {
  gif: "image/gif",
  png: "image/png",
  jpeg: "image/jpeg",
};

/** The last part of a path or an address (its query left out), split at its extension. */
const splitName = (path: string) => {
  const parts = (path.split(/[?#]/)[0] ?? "").split("/").filter(Boolean);
  const name = parts[parts.length - 1] ?? "";
  const dot = name.lastIndexOf(".");
  return dot > 0 ? { base: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() } : { base: name, ext: "" };
};

export function uploadFormat(path: string | null | undefined): UploadFormat {
  const { ext } = splitName((path ?? "").trim());
  return ext === "gif" ? "gif" : ext === "png" ? "png" : "jpeg";
}

/** The name it goes with: the library's file name, with the format's extension. */
export function uploadName(filename: string | null | undefined, format: UploadFormat): string {
  const { base } = splitName((filename ?? "").trim());
  return `${base.trim() || "photo"}.${format === "jpeg" ? "jpg" : format}`;
}
