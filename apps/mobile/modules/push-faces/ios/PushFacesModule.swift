import ExpoModulesCore

/// Where the app saves the faces its pushes show (ADR 0071, addendum of 2026-12-10): a folder in the app group, which
/// the notification service extension (apps/mobile/notification-service) reads when a push arrives, the app open or
/// not. The group is the one the app and its extensions share (`AgentesAppGroup` in the Info.plist, written by
/// plugins/with-notification-service.js). A file URL, as expo-file-system takes it; nil without the group.
public class PushFacesModule: Module {
  public func definition() -> ModuleDefinition {
    Name("PushFaces")

    Function("directory") { () -> String? in
      guard let group = Bundle.main.object(forInfoDictionaryKey: "AgentesAppGroup") as? String,
        let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
      else { return nil }
      let folder = container.appendingPathComponent("PushFaces", isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder.absoluteString
      } catch {
        return nil
      }
    }
  }
}
