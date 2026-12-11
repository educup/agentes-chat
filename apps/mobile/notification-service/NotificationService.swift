import Intents
import UIKit
import UserNotifications

/// A push from someone, with their face in place of the app's icon (ADR 0071, addendum of 2026-12-10). The server
/// sends who it is from beside the push's data (`from`, with `mutable-content`); this extension finds their face,
/// donates the push as their incoming message (`INSendMessageIntent`) and hands iOS the notification updated from it:
/// a communication notification, their face large and the app's icon small in its corner, their name as the title and
/// what they did (`line`) over the text. Anything that fails, or the time running out, leaves the push as it came.
final class NotificationService: UNNotificationServiceExtension {
  private let lock = NSLock()
  private var handler: ((UNNotificationContent) -> Void)?
  private var original: UNNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    lock.lock()
    handler = contentHandler
    original = request.content
    lock.unlock()
    guard let from = Sender(request.content.userInfo) else {
      finish(request.content)
      return
    }
    Faces.face(of: from) { [weak self] face in
      Messages.present(request.content, from: from, face: face) { content in
        self?.finish(content)
      }
    }
  }

  override func serviceExtensionTimeWillExpire() {
    lock.lock()
    let content = original
    lock.unlock()
    if let content { finish(content) }
  }

  /// Hands iOS one content, once.
  private func finish(_ content: UNNotificationContent) {
    lock.lock()
    let done = handler
    handler = nil
    lock.unlock()
    done?(content)
  }
}

/// Who a push is from, as the server sends it (`PushFrom`, packages/adapters/src/push.ts), and the workspace it came
/// from (the push's data, `body.orgId`).
struct Sender {
  let id: String
  let agent: Bool
  let name: String
  let line: String?
  let photo: URL?
  let orgId: String?

  init?(_ userInfo: [AnyHashable: Any]) {
    guard let from = userInfo["from"] as? [String: Any],
      let id = from["id"] as? String, id.range(of: "^[A-Za-z0-9_-]{1,64}$", options: .regularExpression) != nil,
      let kind = from["kind"] as? String, kind == "agent" || kind == "person",
      let name = (from["name"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty
    else { return nil }
    self.id = id
    agent = kind == "agent"
    self.name = String(name.prefix(80))
    let line = (from["line"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.line = line?.isEmpty == false ? line.map { String($0.prefix(120)) } : nil
    let photo = (from["photo"] as? String).flatMap { URL(string: $0) }
    self.photo = photo?.scheme == "https" ? photo : nil
    orgId = (userInfo["body"] as? [String: Any])?["orgId"] as? String
  }

  /// An agent's conversation is the one the share sheet suggests for it (ADR 0213: `<workspace>/<agent>`), so a pick
  /// there opens "Compartilhar com…" with it. A person has none: the share sheet never offers someone it can't send to.
  var conversation: String? {
    guard agent, let orgId, !orgId.isEmpty else { return nil }
    return "\(orgId)/\(id)"
  }
}

/// The face a push from someone shows, as PNG: the one the app saved for them (`PushFaces/<id>.png` in the app group:
/// an agent's still face on its night sky, a person's photo), else a person's photo at an outside address, else their
/// initial on the app's neutral tile, as the app draws a person with no photo.
enum Faces {
  /// The side in pixels: iOS draws the face at most 60 points.
  static let side: CGFloat = 180
  /// A photo fetched for a push is a person's picture: past this it is something else, and the initial shows.
  static let maxBytes = 2 * 1024 * 1024

  static func face(of from: Sender, done: @escaping (Data) -> Void) {
    if let saved = savedFace(from.id) { return done(saved) }
    guard let photo = from.photo else { return done(initial(from.name)) }
    var request = URLRequest(url: photo)
    request.timeoutInterval = 8
    URLSession.shared.dataTask(with: request) { data, response, _ in
      let ok = (response as? HTTPURLResponse).map { (200..<300).contains($0.statusCode) } ?? false
      if ok, let data, data.count <= maxBytes, let image = UIImage(data: data), let png = squared(image) {
        done(png)
      } else {
        done(initial(from.name))
      }
    }.resume()
  }

  private static func savedFace(_ id: String) -> Data? {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "AgentesAppGroup") as? String,
      let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
    else { return nil }
    let file = container.appendingPathComponent("PushFaces", isDirectory: true).appendingPathComponent("\(id).png")
    return try? Data(contentsOf: file)
  }

  /// The photo's middle square, `side` a side.
  private static func squared(_ image: UIImage) -> Data? {
    let size = image.size
    let edge = min(size.width, size.height)
    guard edge > 0 else { return nil }
    let scale = side / edge
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format).pngData { _ in
      let drawn = CGSize(width: size.width * scale, height: size.height * scale)
      image.draw(in: CGRect(origin: CGPoint(x: (side - drawn.width) / 2, y: (side - drawn.height) / 2), size: drawn))
    }
  }

  /// Their first letter on the neutral tile of a person with no photo, in its dark scheme (light ink).
  static func initial(_ name: String) -> Data {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    let bounds = CGRect(x: 0, y: 0, width: side, height: side)
    return UIGraphicsImageRenderer(size: bounds.size, format: format).pngData { context in
      let colors = [UIColor(rgb: 0x3A3A37).cgColor, UIColor(rgb: 0x2A2A28).cgColor] as CFArray
      if let gradient = CGGradient(colorsSpace: CGColorSpaceCreateDeviceRGB(), colors: colors, locations: [0, 1]) {
        context.cgContext.drawLinearGradient(
          gradient,
          start: CGPoint(x: side * 0.3, y: 0),
          end: CGPoint(x: side * 0.7, y: side),
          options: [.drawsBeforeStartLocation, .drawsAfterEndLocation]
        )
      }
      let letter = firstLetter(name) as NSString
      let attributes: [NSAttributedString.Key: Any] = [
        .font: UIFont.systemFont(ofSize: side * 0.42, weight: .semibold),
        .foregroundColor: UIColor(rgb: 0xEFEFEC),
      ]
      let size = letter.size(withAttributes: attributes)
      letter.draw(at: CGPoint(x: (side - size.width) / 2, y: (side - size.height) / 2), withAttributes: attributes)
    }
  }

  /// The first letter or digit, upper case (an emoji before the name gives way to it); "?" with none.
  private static func firstLetter(_ name: String) -> String {
    let letter = name.first { $0.isLetter || $0.isNumber }
    return letter.map { String($0).uppercased() } ?? "?"
  }
}

/// The push as the sender's incoming message.
enum Messages {
  static func present(
    _ content: UNNotificationContent,
    from: Sender,
    face: Data,
    done: @escaping (UNNotificationContent) -> Void
  ) {
    let image = INImage(imageData: face)
    let me = INPerson(
      personHandle: INPersonHandle(value: nil, type: .unknown),
      nameComponents: nil,
      displayName: nil,
      image: nil,
      contactIdentifier: nil,
      customIdentifier: nil,
      isMe: true,
      suggestionType: .none
    )
    let sender = INPerson(
      personHandle: INPersonHandle(value: from.id, type: .unknown),
      nameComponents: nil,
      displayName: from.name,
      image: image,
      contactIdentifier: nil,
      customIdentifier: from.id,
      isMe: false,
      suggestionType: .none
    )
    // The name is the title now: what the title said besides it goes over the text.
    let text = [from.line, content.body.isEmpty ? nil : content.body].compactMap { $0 }.joined(separator: "\n")
    let intent = INSendMessageIntent(
      recipients: [me],
      outgoingMessageType: .outgoingMessageText,
      content: text,
      speakableGroupName: nil,
      conversationIdentifier: from.conversation,
      serviceName: nil,
      sender: sender,
      attachments: nil
    )
    intent.setImage(image, forParameterNamed: \.sender)
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    if let conversation = from.conversation { interaction.groupIdentifier = conversation }
    interaction.donate { _ in
      guard let mutable = content.mutableCopy() as? UNMutableNotificationContent else { return done(content) }
      mutable.title = from.name
      mutable.body = text
      do {
        done(try mutable.updating(from: intent))
      } catch {
        done(content)
      }
    }
  }
}

extension UIColor {
  fileprivate convenience init(rgb: UInt32) {
    self.init(
      red: CGFloat((rgb >> 16) & 0xFF) / 255,
      green: CGFloat((rgb >> 8) & 0xFF) / 255,
      blue: CGFloat(rgb & 0xFF) / 255,
      alpha: 1
    )
  }
}
