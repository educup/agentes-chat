import { Directory, File, Paths } from "expo-file-system";
import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { Asset } from "expo-media-library";
import type { LocalFile } from "../../files/local-files";
import {
  isLibraryUri,
  LIBRARY_MAX_SIDE,
  UPLOAD_QUALITY,
  UPLOAD_TYPE,
  type UploadFormat,
  uploadFormat,
  uploadName,
} from "./photo-file";

/** One file per library photo, started once (at the latest when it goes up) and shared by everything that sends it. */
const jobs = new Map<string, Promise<LocalFile>>();
/** The files made: the phone's own copy of a sent photo is that file, not the library's address. */
const made = new Map<string, string>();

/**
 * The file to upload for one waiting in the field: a photo from the library (`ph://…`) as a file in the cache, made
 * from the original's full size (downloaded from iCloud if it lives there) as `uploadFormat` says; anything else as it
 * is. A failure is forgotten, so the next try starts over.
 */
export function readyToUpload(file: LocalFile): Promise<LocalFile> {
  if (!isLibraryUri(file.uri)) return Promise.resolve(file);
  const known = jobs.get(file.uri);
  if (known) return known;
  const job = fromLibrary(file).catch((error: unknown) => {
    jobs.delete(file.uri);
    throw error;
  });
  jobs.set(file.uri, job);
  return job;
}

/** The phone's own copy of a file it sent: the file made from a library photo once there is one. */
export const sentCopyOf = (uri: string) => made.get(uri) ?? uri;

async function fromLibrary(file: LocalFile): Promise<LocalFile> {
  const original = await new Asset(file.uri).getUri();
  const format = uploadFormat(original);
  const name = uploadName(file.name, format);
  const ready = format === "gif" ? await copied(original, name) : await redrawn(original, format);
  made.set(file.uri, ready.uri);
  const bytes = new File(ready.uri).size;
  return {
    ...file,
    uri: ready.uri,
    name,
    type: UPLOAD_TYPE[format],
    ...(ready.width && ready.height ? { width: ready.width, height: ready.height } : {}),
    ...(bytes ? { size: bytes } : {}),
  };
}

/** A GIF, frames and all: the original itself, in the cache (the library's file is only lent while the app runs). */
async function copied(original: string, name: string): Promise<{ uri: string; width?: number; height?: number }> {
  const dir = new Directory(Paths.cache, "library", String(Date.now()));
  dir.create({ intermediates: true, idempotent: true });
  const to = new File(dir, name);
  await new File(original).copy(to);
  return { uri: to.uri };
}

/**
 * The original decoded no larger than `LIBRARY_MAX_SIDE` (a 48 MP photo never whole in memory) and saved again, which
 * leaves its location behind.
 */
async function redrawn(original: string, format: Exclude<UploadFormat, "gif">) {
  const context = ImageManipulator.manipulate(original, { maxWidth: LIBRARY_MAX_SIDE, maxHeight: LIBRARY_MAX_SIDE });
  try {
    const image = await context.renderAsync();
    try {
      return await image.saveAsync(
        format === "png" ? { format: SaveFormat.PNG } : { format: SaveFormat.JPEG, compress: UPLOAD_QUALITY },
      );
    } finally {
      image.release();
    }
  } finally {
    context.release();
  }
}
