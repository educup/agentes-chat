import { FilterMode, ImageFormat, MipmapMode, type SkImage, Skia } from "@shopify/react-native-skia";
import { type Directory, File } from "expo-file-system";
import type { AgentLookInput } from "@/agent/looks";
import { appHeaders, readCookie } from "@/lib/auth";
import { type PhotoSource, photoSource } from "@/lib/photo";
import { serverUrl } from "@/lib/server";
import { faceKey, stillFace } from "../live-activity/faces";
import { pushFacesFolder } from "./native";
import { agentFaceKey, facesPlan, personFaceKey, type WantedFace } from "./plan";

/**
 * The faces the app's pushes show in place of its icon (ADR 0071, addendum of 2026-12-10), saved where the phone reads
 * them when a push arrives (`pushFacesFolder`): each agent's still face on its night sky, square (the system cuts its
 * own circle, as the share sheet's), and each person's photo, read with the session, its middle square. One PNG per id,
 * drawn again only when what it is drawn from changed (`index.json`). Never throws: a push without a face shows their
 * initial.
 */

/** A face's side in pixels: the largest the systems draw it (60 points at 3x on an iPhone, 48 dp on Android). */
export const PUSH_FACE_PX = 240;

/** What each face was drawn from, kept beside them. */
const INDEX = "index.json";

export interface PushFacesInput {
  agents: readonly { id: string; look: AgentLookInput }[];
  /** A person's photo as it is stored (an app path, or a sign-in provider's address); null for none. */
  people: readonly { id: string; photo: string | null }[];
}

/** One write at a time: a newer list waits for the one in progress, then saves only what is still missing. */
let writing: Promise<void> = Promise.resolve();

export function writePushFaces(input: PushFacesInput): Promise<void> {
  writing = writing.then(() => write(input)).catch(() => undefined);
  return writing;
}

async function write({ agents, people }: PushFacesInput): Promise<void> {
  const folder = pushFacesFolder();
  if (!folder) return;
  if (!folder.exists) folder.create({ intermediates: true, idempotent: true });
  const index = new File(folder, INDEX);
  const drawn = readIndex(index);
  const looks = new Map(agents.map((a) => [a.id, a.look]));
  const headers = appHeaders(await readCookie());
  const photos = new Map<string, PhotoSource>();
  const wanted: WantedFace[] = agents.map((a) => ({ id: a.id, key: agentFaceKey(faceKey(a.look)) }));
  for (const person of people) {
    const source = photoSource(person.photo, serverUrl(), headers);
    if (source) photos.set(person.id, source);
    wanted.push({ id: person.id, key: source ? personFaceKey(source.uri) : null });
  }
  const plan = facesPlan(drawn, wanted);
  if (plan.draw.length === 0 && plan.remove.length === 0) return;
  for (const id of plan.remove) {
    deleteFile(folder, id);
    delete drawn[id];
  }
  for (const { id, key } of plan.draw) {
    const look = looks.get(id);
    const photo = photos.get(id);
    const png = look ? agentPng(id, look) : photo ? await personPng(photo) : null;
    if (!png) continue;
    try {
      new File(folder, `${id}.png`).write(png);
      drawn[id] = key;
    } catch {}
  }
  try {
    index.write(JSON.stringify(drawn));
  } catch {}
}

function readIndex(index: File): Record<string, string> {
  try {
    if (!index.exists) return {};
    const parsed = JSON.parse(index.textSync()) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, string>) : {};
  } catch {
    return {};
  }
}

function deleteFile(folder: Directory, id: string) {
  try {
    const file = new File(folder, `${id}.png`);
    if (file.exists) file.delete();
  } catch {}
}

function agentPng(id: string, look: AgentLookInput): Uint8Array | null {
  try {
    return stillFace(id, look, PUSH_FACE_PX, false)?.encodeToBytes(ImageFormat.PNG, 100) ?? null;
  } catch {
    return null;
  }
}

async function personPng(photo: PhotoSource): Promise<Uint8Array | null> {
  try {
    const res = await fetch(photo.uri, photo.headers ? { headers: photo.headers } : undefined);
    if (!res.ok) return null;
    const image = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(new Uint8Array(await res.arrayBuffer())));
    return image ? middleSquare(image) : null;
  } catch {
    return null;
  }
}

/** The photo's middle square, `PUSH_FACE_PX` a side, as PNG. */
function middleSquare(image: SkImage): Uint8Array | null {
  const side = Math.min(image.width(), image.height());
  const surface = side > 0 ? Skia.Surface.Make(PUSH_FACE_PX, PUSH_FACE_PX) : null;
  if (!surface) return null;
  surface
    .getCanvas()
    .drawImageRectOptions(
      image,
      Skia.XYWHRect((image.width() - side) / 2, (image.height() - side) / 2, side, side),
      Skia.XYWHRect(0, 0, PUSH_FACE_PX, PUSH_FACE_PX),
      FilterMode.Linear,
      MipmapMode.Linear,
      null,
    );
  surface.flush();
  return surface.makeImageSnapshot().encodeToBytes(ImageFormat.PNG, 100);
}
