import Foundation
import Security

// What the watch reads from the server (`GET /api/app/watch`, ADR 0279), the session the iPhone hands it, and where
// both are kept: a keychain group the app and its complications share, so the complications draw the last snapshot
// and fetch a new one on their own.

struct WatchSnapshot: Codable, Equatable {
  var v: Int
  var at: Double
  var now: [WatchItem]
  var team: [WatchAgent]
  var orgs: [WatchOrg]
  /// The other people in each workspace, whoever wrote to you first.
  var people: [WatchPerson] = []
  /// Your conversations, unread first.
  var chats: [WatchChat] = []

  enum CodingKeys: String, CodingKey { case v, at, now, team, orgs, people, chats }

  static let empty = WatchSnapshot(v: 1, at: 0, now: [], team: [], orgs: [])

  var waiting: [WatchItem] { now.filter { $0.isRequest } }
  var working: [WatchItem] { now.filter { !$0.isRequest } }

  func org(_ id: String) -> WatchOrg? { orgs.first { $0.id == id } }
  /// A workspace's name only matters when there are several.
  var manyOrgs: Bool { orgs.count > 1 }
}

extension WatchSnapshot {
  /// A snapshot kept by an older build has no people or conversations yet: they read as none.
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    v = try c.decode(Int.self, forKey: .v)
    at = try c.decode(Double.self, forKey: .at)
    now = try c.decode([WatchItem].self, forKey: .now)
    team = try c.decode([WatchAgent].self, forKey: .team)
    orgs = try c.decode([WatchOrg].self, forKey: .orgs)
    people = try c.decodeIfPresent([WatchPerson].self, forKey: .people) ?? []
    chats = try c.decodeIfPresent([WatchChat].self, forKey: .chats) ?? []
  }
}

struct WatchOrg: Codable, Equatable, Hashable {
  var id: String
  var name: String
  /// Its logo, an app path read with the session; nil: its initial.
  var logo: String? = nil
  /// Its accent ("#rrggbb"), the initial's tile; nil: neutral.
  var accent: String? = nil
}

/// Someone else in a workspace: their photo or initial, whether they are here, and what they last wrote you.
struct WatchPerson: Codable, Equatable, Hashable, Identifiable {
  var id: String
  var orgId: String
  var name: String
  var photo: String?
  /// "online", "away", "busy", "out" (of office) or "offline".
  var presence: String
  /// What they wrote about what they do, the emoji first.
  var status: String?
  /// Your DM with them, once there is one.
  var dmId: String?
  var unread: Int
  /// Their last message to you, while unread.
  var line: String?
  var lastAt: Double?
}

/// A conversation: a channel you are in, or a DM.
struct WatchChat: Codable, Equatable, Hashable, Identifiable {
  struct With: Codable, Equatable, Hashable {
    /// "person" or "agent".
    var type: String
    var id: String
    var look: AgentLook?
    var photo: String?
  }
  struct Last: Codable, Equatable, Hashable {
    /// Who wrote it; empty when you did.
    var author: String
    var mine: Bool
    var text: String
    /// "gif", "sticker" or "voice", sent with no words.
    var media: String?
    var at: Double
  }
  var id: String
  var orgId: String
  /// "channel" or "dm".
  var kind: String
  var name: String
  var with: With?
  var unread: Int
  var mentions: Int
  var muted: Bool
  var last: Last?

  var fresh: Bool { unread > 0 && !muted }
}

/// A message, as the watch reads a conversation (`GET /api/app/watch/chats/…`).
struct WatchMessage: Codable, Equatable, Hashable, Identifiable {
  struct Author: Codable, Equatable, Hashable {
    /// "person", "agent" or "app".
    var type: String
    var id: String?
    var name: String
    var look: AgentLook?
    var photo: String?
  }
  var id: String
  var author: Author
  var mine: Bool
  /// Yours: the id it was sent with, so a voice message sent from the wrist knows when it has arrived.
  var clientId: String? = nil
  /// Markdown.
  var text: String
  var media: String?
  var files: Int
  var at: Double

  var date: Date { Date(timeIntervalSince1970: at / 1000) }
}

struct WatchChatThread: Codable, Equatable {
  var id: String
  var orgId: String
  var kind: String
  var name: String
  var messages: [WatchMessage]
}

struct WatchApproval: Codable, Equatable, Hashable {
  var id: String
  var title: String
  var why: String
  var expiresAt: Double
}

struct WatchItem: Codable, Equatable, Hashable, Identifiable {
  /// "working", "paused", or a request: "approval", "question", "secret".
  var kind: String
  var agentId: String
  var agentName: String
  var orgId: String
  var `where`: String
  var channelId: String?
  var threadId: String?
  var messageId: String?
  var since: Double
  var resumesAt: Double?
  var line: String
  var look: AgentLook
  var approval: WatchApproval?

  var id: String { "\(kind):\(agentId)" }
  var isRequest: Bool { kind == "approval" || kind == "question" || kind == "secret" }
  var sinceDate: Date { Date(timeIntervalSince1970: since / 1000) }
}

struct WatchAgent: Codable, Equatable, Hashable, Identifiable {
  var id: String
  var orgId: String
  var name: String
  var role: String
  var look: AgentLook
  var presence: String
  var working: Bool
  var line: String?
  var activeAt: Double?
}

/// What the iPhone hands over: the server, the session's cookie and the person's language.
struct WatchSession: Codable, Equatable {
  var server: String
  var cookie: String
  var locale: String?
}

/// A message, as much of it as the watch reads (`GET …/channels/{id}/messages`).
struct ChatMessage: Codable, Equatable, Identifiable {
  struct Author: Codable, Equatable {
    var type: String
    var id: String?
  }
  struct Handled: Codable, Equatable {
    var agentId: String
    var status: String
  }
  struct Receipts: Codable, Equatable {
    var handled: [Handled]?
  }
  var id: String
  var author: Author
  var body: String
  var createdAt: String
  var receipts: Receipts?
  /// The id its sender gave it: a voice message from the wrist is found by it once its words are in.
  var clientId: String? = nil
}

enum WatchError: Error, Equatable {
  /// No session, or the server refused it (401): the iPhone hands a new one.
  case signedOut
  case server(Int)
  case offline
}

/// The server, with the iPhone's session: the app's headers (no Origin, `X-Agentes-Client: mobile`, the cookie;
/// ADR 0035 §3), and nothing kept in a cookie jar.
struct WatchAPI {
  var session: WatchSession

  private static let urlSession: URLSession = {
    let config = URLSessionConfiguration.ephemeral
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = 20
    config.waitsForConnectivity = false
    return URLSession(configuration: config)
  }()

  /// `body` goes as JSON; `form` as it is, with its content type (a recording's multipart form).
  private func request(
    _ path: String, method: String = "GET", body: [String: Any]? = nil, form: (Data, String)? = nil
  ) async throws -> Data {
    guard let url = URL(string: session.server + "/api/app" + path) else { throw WatchError.server(0) }
    var req = URLRequest(url: url)
    req.httpMethod = method
    req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
    req.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    req.setValue("application/json", forHTTPHeaderField: "Accept")
    req.setValue(session.locale ?? Locale.preferredLanguages.first ?? "en", forHTTPHeaderField: "Accept-Language")
    if let body {
      req.setValue("application/json", forHTTPHeaderField: "Content-Type")
      req.httpBody = try JSONSerialization.data(withJSONObject: body)
    } else if let form {
      req.setValue(form.1, forHTTPHeaderField: "Content-Type")
      req.httpBody = form.0
    }
    let data: Data
    let response: URLResponse
    do {
      (data, response) = try await Self.urlSession.data(for: req)
    } catch {
      throw WatchError.offline
    }
    let status = (response as? HTTPURLResponse)?.statusCode ?? 0
    if status == 401 { throw WatchError.signedOut }
    guard (200..<300).contains(status) else { throw WatchError.server(status) }
    return data
  }

  func snapshot() async throws -> WatchSnapshot {
    try JSONDecoder().decode(WatchSnapshot.self, from: try await request("/watch"))
  }

  func decide(orgId: String, approvalId: String, approve: Bool) async throws {
    _ = try await request("/organizations/\(orgId)/approvals/\(approvalId)/\(approve ? "approve" : "refuse")", method: "POST", body: [:])
  }

  /// The person's conversation with an agent, opened if it isn't yet.
  func conversation(orgId: String, agentId: String) async throws -> String {
    try await openDm(orgId: orgId, body: ["agentId": agentId])
  }

  /// The person's DM with someone else, opened if it isn't yet.
  func conversation(orgId: String, userId: String) async throws -> String {
    try await openDm(orgId: orgId, body: ["userId": userId])
  }

  private func openDm(orgId: String, body: [String: Any]) async throws -> String {
    struct Opened: Decodable { var channelId: String }
    let data = try await request("/organizations/\(orgId)/dms", method: "POST", body: body)
    return try JSONDecoder().decode(Opened.self, from: data).channelId
  }

  /// One conversation as the wrist reads it: its latest messages, with who wrote each.
  func chat(orgId: String, channelId: String) async throws -> WatchChatThread {
    try JSONDecoder().decode(WatchChatThread.self, from: try await request("/watch/chats/\(orgId)/\(channelId)"))
  }

  /// Read up to now, as opening it on the phone.
  func markRead(orgId: String, channelId: String) async throws {
    _ = try await request("/organizations/\(orgId)/channels/\(channelId)/read", method: "POST", body: [:])
  }

  /// A photo or a logo. The server's own files (a path, or its own address) go with the session; a sign-in
  /// provider's photo goes as it is, never with the cookie.
  func image(_ address: String) async throws -> Data {
    let clean = String(address.split(separator: "#", maxSplits: 1, omittingEmptySubsequences: false).first ?? "")
    let ours: Bool
    let url: URL?
    if clean.hasPrefix("/"), !clean.hasPrefix("//") {
      ours = true
      url = URL(string: session.server + clean)
    } else {
      url = URL(string: clean)
      ours = url.map { $0.scheme == "https" && origin($0) == URL(string: session.server).map(origin) } ?? false
    }
    guard let url, url.scheme == "https" || ours else { throw WatchError.server(0) }
    var req = URLRequest(url: url)
    if ours {
      req.setValue(session.cookie, forHTTPHeaderField: "Cookie")
      req.setValue("mobile", forHTTPHeaderField: "X-Agentes-Client")
    }
    let (data, response) = try await Self.urlSession.data(for: req)
    guard let status = (response as? HTTPURLResponse)?.statusCode, (200..<300).contains(status) else {
      throw WatchError.server((response as? HTTPURLResponse)?.statusCode ?? 0)
    }
    return data
  }

  private func origin(_ url: URL) -> String { "\(url.scheme ?? "")://\(url.host ?? ""):\(url.port ?? 0)" }

  func send(orgId: String, channelId: String, text: String) async throws -> ChatMessage {
    let data = try await request("/organizations/\(orgId)/channels/\(channelId)/messages", method: "POST", body: ["body": text])
    return try JSONDecoder().decode(ChatMessage.self, from: data)
  }

  /// Whether the workspace takes voice messages from you (`GET …/voice/allowed`).
  func voiceAllowed(orgId: String) async throws -> Bool {
    struct Allowed: Decodable { var allowed: Bool }
    return try JSONDecoder().decode(Allowed.self, from: try await request("/organizations/\(orgId)/voice/allowed")).allowed
  }

  /// Sends a voice message (`POST …/channels/{id}/voice`, ADR 0100), as the phone does: the recording, how long it
  /// lasts, its wave and the id it is sent with (a resend with the same id is the same message). The message follows
  /// once its words are in.
  func sendVoice(
    orgId: String, channelId: String, audio: Data, durationMs: Int, peaks: [Double], clientId: String,
    language: String?
  ) async throws {
    let boundary = "agentes-\(UUID().uuidString)"
    var form = Data()
    func part(_ name: String, _ value: String) {
      form.append(Data("--\(boundary)\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
    }
    let wave =
      (try? JSONSerialization.data(withJSONObject: peaks)).flatMap { String(data: $0, encoding: .utf8) } ?? "[]"
    part("durationMs", String(durationMs))
    part("peaks", wave)
    part("clientId", clientId)
    if let language, !language.isEmpty { part("language", String(language.prefix(8))) }
    let file = "Content-Disposition: form-data; name=\"file\"; filename=\"voice.m4a\"\r\nContent-Type: audio/mp4"
    form.append(Data("--\(boundary)\r\n\(file)\r\n\r\n".utf8))
    form.append(audio)
    form.append(Data("\r\n--\(boundary)--\r\n".utf8))
    _ = try await request(
      "/organizations/\(orgId)/channels/\(channelId)/voice", method: "POST",
      form: (form, "multipart/form-data; boundary=\(boundary)"))
  }

  func messages(orgId: String, channelId: String, limit: Int = 12) async throws -> [ChatMessage] {
    struct Page: Decodable { var messages: [ChatMessage] }
    let data = try await request("/organizations/\(orgId)/channels/\(channelId)/messages?limit=\(limit)")
    return try JSONDecoder().decode(Page.self, from: data).messages
  }
}

/// The keychain the app and its complications share (`AgentesKeychainGroup` in their Info.plist: the team's prefix and
/// `<bundle id>.watch`). Where the group isn't there (an unsigned build), the app's own keychain.
enum WatchKeychain {
  private static let service = "chat.agentes.watch"

  private static var group: String? {
    guard let g = Bundle.main.object(forInfoDictionaryKey: "AgentesKeychainGroup") as? String,
      !g.isEmpty, !g.contains("$(")
    else { return nil }
    return g
  }

  private static func query(_ account: String, group: String?) -> [String: Any] {
    var q: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
    ]
    if let group { q[kSecAttrAccessGroup as String] = group }
    return q
  }

  static func save(_ data: Data, as account: String) {
    for g in [group, nil] {
      let q = query(account, group: g)
      SecItemDelete(q as CFDictionary)
      var add = q
      add[kSecValueData as String] = data
      add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
      if SecItemAdd(add as CFDictionary, nil) == errSecSuccess { return }
      if g == nil { return }
    }
  }

  static func load(_ account: String) -> Data? {
    for g in [group, nil] {
      var q = query(account, group: g)
      q[kSecReturnData as String] = true
      q[kSecMatchLimit as String] = kSecMatchLimitOne
      var out: AnyObject?
      if SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data { return data }
      if g == nil { break }
    }
    return nil
  }

  static func delete(_ account: String) {
    for g in [group, nil] { SecItemDelete(query(account, group: g) as CFDictionary) }
  }

  static var session: WatchSession? {
    get { load("session").flatMap { try? JSONDecoder().decode(WatchSession.self, from: $0) } }
    set {
      if let newValue, let data = try? JSONEncoder().encode(newValue) { save(data, as: "session") } else { delete("session") }
    }
  }

  static var snapshot: WatchSnapshot? {
    get { load("snapshot").flatMap { try? JSONDecoder().decode(WatchSnapshot.self, from: $0) } }
    set {
      if let newValue, let data = try? JSONEncoder().encode(newValue) { save(data, as: "snapshot") } else { delete("snapshot") }
    }
  }
}
