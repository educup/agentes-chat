import { requireOptionalNativeModule } from "expo";
import { Directory } from "expo-file-system";

/**
 * Where the faces of the app's pushes are saved (ADR 0071, addendum of 2026-12-10), through modules/push-faces: the
 * app group on the iPhone (its notification service extension reads them), the app's files on Android (its
 * notification receiver does). A build without the module saves none, and its pushes keep the app's icon.
 */
interface PushFacesNative {
  directory(): string | null;
}

const native = requireOptionalNativeModule<PushFacesNative>("PushFaces");

/** The faces' folder, made if missing; null in a build without it. */
export function pushFacesFolder(): Directory | null {
  try {
    const uri = native?.directory();
    return uri ? new Directory(uri.replace(/\/+$/, "")) : null;
  } catch {
    return null;
  }
}

/** Signing out: the faces go with the account (the next one's are saved anew). */
export async function forgetPushFaces(): Promise<void> {
  try {
    const folder = pushFacesFolder();
    if (folder?.exists) folder.delete();
  } catch {}
}
