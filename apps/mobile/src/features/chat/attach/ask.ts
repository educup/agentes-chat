import { Camera } from "expo-camera";
import { requestPermissionsAsync } from "expo-media-library";
import { AppState } from "react-native";
import { type AccessAnswer, accessOf, answerOf } from "./routes";

/** The system's question for the photos, answered (`answerOf`). */
export async function askPhotos(): Promise<AccessAnswer> {
  const access = accessOf(await requestPermissionsAsync(false, ["photo"]));
  return access ? answerOf(access) : "denied";
}

/** The system's question for the camera, answered. */
export async function askCamera(): Promise<AccessAnswer> {
  const access = accessOf(await Camera.requestCameraPermissionsAsync());
  return access ? answerOf(access) : "denied";
}

/** Once the app is in front again: the system's question takes it out of front while it shows. */
export function whenActive(): Promise<void> {
  return new Promise((done) => {
    if (AppState.currentState === "active") {
      done();
      return;
    }
    const subscription = AppState.addEventListener("change", (state) => {
      if (state !== "active") return;
      subscription.remove();
      done();
    });
  });
}
