import Foundation
import ImageIO
import Observation
import SwiftUI
import UIKit
import WatchKit
import WidgetKit

/// A conversation with one agent from the wrist: what was said, what it answered, and where its work is.
struct Talk: Equatable {
  enum Phase: Equatable {
    case idle
    case sending
    /// The agent's run: "queued", "running", "waiting_approval", "waiting_input".
    case working(String)
    case answered
    case failed
  }

  var agentId: String
  var said: String = ""
  /// Said by voice: how long the take lasts, shown until its words are in (then `said` holds them).
  var voiceMs: Int? = nil
  var reply: String = ""
  var phase: Phase = .idle
}

/// A conversation open on the wrist: its latest messages, and what you sent that hasn't come back yet.
struct ChatState: Equatable {
  var thread: WatchChatThread?
  /// The last read failed (the messages already there stay).
  var failed = false
  /// Sent from the wrist, shown at the end until the conversation has it.
  var sending: [String] = []
  /// Voice messages sent from the wrist, shown at the end until their messages come (with their words).
  var voices: [PendingVoice] = []
  var sendFailed = false
  /// The last message marked read from the wrist.
  var readUpTo: String?
}

/// What the app shows and does (ADR 0279): the snapshot, read every few seconds while the app is in front and kept
/// for the complications; deciding an approval; talking to an agent; reading a conversation and answering it.
@Observable
@MainActor
final class WatchStore {
  var session: WatchSession? = WatchKeychain.session
  var snapshot: WatchSnapshot = WatchKeychain.snapshot ?? .empty
  /// Whether the last read reached the server.
  var reachable = true
  /// A read has arrived since the app opened.
  var loaded = false
  var talks: [String: Talk] = [:]
  /// When each face first showed, so it forms from the sky's pixels once.
  var formedAt: [String: Date] = [:]
  /// Shown with sample data (screenshots in a debug build).
  var demo = false

  /// Conversations opened on the wrist, by channel.
  var chats: [String: ChatState] = [:]
  /// Whether each workspace takes voice messages from you; absent until asked (the microphone shows meanwhile).
  var voice: [String: Bool] = [:]
  /// Photos and logos, by address: drawn at once the next time.
  var images: [String: UIImage] = [:]

  private var poller: Task<Void, Never>?
  private var channels: [String: String] = [:]
  /// Asked for while a screen draws: kept out of what the screens follow.
  @ObservationIgnored private var loadingImages: Set<String> = []

  init() {
    #if DEBUG
      if let scene = Demo.scene {
        demo = true
        Demo.load(into: self, scene: scene)
        return
      }
    #endif
    PhoneLink.shared.onSession = { [weak self] session in
      guard let self else { return }
      let changed = self.session != session
      self.session = session
      if session == nil {
        self.snapshot = .empty
        WatchKeychain.snapshot = nil
        WidgetCenter.shared.reloadAllTimelines()
      } else if changed {
        Task { await self.refresh() }
      }
    }
  }

  var api: WatchAPI? { session.map { WatchAPI(session: $0) } }

  /// Reads every `seconds` while the app is in front.
  func startPolling(every seconds: Double = 8) {
    guard !demo else { return }
    poller?.cancel()
    poller = Task { [weak self] in
      while !Task.isCancelled {
        await self?.refresh()
        try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
      }
    }
  }

  func stopPolling() {
    poller?.cancel()
    poller = nil
  }

  func refresh() async {
    guard !demo else { return }
    guard let api else {
      PhoneLink.shared.ask()
      return
    }
    do {
      let next = try await api.snapshot()
      reachable = true
      loaded = true
      if next != snapshot {
        let before = Set(snapshot.waiting.map(\.id))
        withAnimation(.snappy) { snapshot = next }
        WatchKeychain.snapshot = next
        WidgetCenter.shared.reloadAllTimelines()
        // A new request on the wrist taps it.
        if next.waiting.contains(where: { !before.contains($0.id) }), loaded { WKInterfaceDevice.current().play(.notification) }
      }
    } catch WatchError.signedOut {
      session = nil
      WatchKeychain.session = nil
      PhoneLink.shared.ask()
    } catch {
      reachable = false
    }
  }

  /// The first time a face shows: when it started forming.
  func formingSince(_ key: String) -> Date {
    if let at = formedAt[key] { return at }
    let now = Date()
    formedAt[key] = now
    return now
  }

  // MARK: Approvals

  /// Approves or refuses the request `item` asks; true when the server took it.
  func decide(_ item: WatchItem, approve: Bool) async -> Bool {
    guard let approval = item.approval else { return false }
    if demo { return true }
    guard let api else { return false }
    do {
      try await api.decide(orgId: item.orgId, approvalId: approval.id, approve: approve)
      withAnimation(.snappy) { snapshot.now.removeAll { $0.id == item.id } }
      Task { await refresh() }
      return true
    } catch {
      return false
    }
  }

  // MARK: Photos and logos

  /// Loads a photo or a logo once; nil until it has come (and when it can't), so the initial shows meanwhile.
  func image(_ address: String?) -> UIImage? {
    guard let address, !address.isEmpty else { return nil }
    if let hit = images[address] { return hit }
    guard !demo, let api, !loadingImages.contains(address) else { return nil }
    loadingImages.insert(address)
    Task {
      if let data = try? await api.image(address), let image = Self.thumbnail(data, pixels: 120) {
        images[address] = image
      }
    }
    return nil
  }

  /// A photo read small (ImageIO): a wrist never draws one bigger than a face.
  nonisolated static func thumbnail(_ data: Data, pixels: Int) -> UIImage? {
    guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
    let options: [CFString: Any] = [
      kCGImageSourceCreateThumbnailFromImageAlways: true,
      kCGImageSourceCreateThumbnailWithTransform: true,
      kCGImageSourceThumbnailMaxPixelSize: pixels,
    ]
    guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
      return UIImage(data: data)
    }
    return UIImage(cgImage: image)
  }

  // MARK: Conversations

  /// Your DM with someone, opened on the server the first time.
  func dm(with person: WatchPerson) async -> String? {
    if let id = person.dmId { return id }
    let key = "\(person.orgId):\(person.id)"
    if let known = channels[key] { return known }
    if demo { return "demo:\(person.id)" }
    guard let api, let id = try? await api.conversation(orgId: person.orgId, userId: person.id) else { return nil }
    channels[key] = id
    return id
  }

  /// Reads a conversation's latest messages; with `markRead` (it is on screen), marks what came read, as the phone does
  /// while a conversation is open.
  func loadChat(orgId: String, channelId: String, markRead: Bool = false) async {
    if demo {
      #if DEBUG
        if chats[channelId]?.thread == nil { chats[channelId] = ChatState(thread: Demo.thread(channelId)) }
      #endif
      return
    }
    guard let api else { return }
    do {
      let thread = try await api.chat(orgId: orgId, channelId: channelId)
      var state = chats[channelId] ?? ChatState()
      // What was sent leaves the end once the conversation has it; a voice message by the id it went with, or once
      // it has waited longer than its words take (nothing was heard in it).
      let said = Set(thread.messages.filter(\.mine).map(\.text))
      state.sending.removeAll { said.contains($0) }
      let arrived = Set(thread.messages.compactMap(\.clientId))
      state.voices.removeAll {
        arrived.contains($0.clientId) || -$0.at.timeIntervalSinceNow > VoiceLimits.wait($0.durationMs)
      }
      state.thread = thread
      state.failed = false
      let newest = thread.messages.last?.id
      let unread = markRead && newest != nil && newest != state.readUpTo
      if unread { state.readUpTo = newest }
      if chats[channelId] != state { withAnimation(.snappy) { chats[channelId] = state } }
      if unread {
        try? await api.markRead(orgId: orgId, channelId: channelId)
        if let i = snapshot.chats.firstIndex(where: { $0.id == channelId }) { snapshot.chats[i].unread = 0 }
        for i in snapshot.people.indices where snapshot.people[i].dmId == channelId {
          snapshot.people[i].unread = 0
          snapshot.people[i].line = nil
        }
      }
    } catch {
      chats[channelId, default: ChatState()].failed = true
    }
  }

  /// Answers a conversation from the wrist; true when the server took it.
  @discardableResult
  func reply(_ text: String, orgId: String, channelId: String) async -> Bool {
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return false }
    withAnimation(.snappy) {
      chats[channelId, default: ChatState()].sending.append(words)
      chats[channelId]?.sendFailed = false
    }
    if demo { return true }
    guard let api else { return false }
    do {
      _ = try await api.send(orgId: orgId, channelId: channelId, text: words)
      WKInterfaceDevice.current().play(.click)
      await loadChat(orgId: orgId, channelId: channelId)
      return true
    } catch {
      withAnimation(.snappy) {
        chats[channelId]?.sending.removeAll { $0 == words }
        chats[channelId]?.sendFailed = true
      }
      return false
    }
  }

  /// Answers a conversation with a voice message; it shows at the end until its message comes.
  func replyVoice(_ take: VoiceTake, orgId: String, channelId: String) async {
    let pending = PendingVoice(clientId: take.clientId, durationMs: take.durationMs, at: Date())
    withAnimation(.snappy) {
      chats[channelId, default: ChatState()].voices.append(pending)
      chats[channelId]?.sendFailed = false
    }
    if demo { return }
    if await upload(take, orgId: orgId, channelId: channelId) {
      await loadChat(orgId: orgId, channelId: channelId)
    } else {
      withAnimation(.snappy) {
        chats[channelId]?.voices.removeAll { $0.clientId == take.clientId }
        chats[channelId]?.sendFailed = true
      }
    }
  }

  // MARK: Voice messages

  /// Asks once whether a workspace takes voice messages from you (voice can be off, or come with a plan).
  func checkVoice(_ orgId: String) async {
    if demo {
      voice[orgId] = true
      return
    }
    guard voice[orgId] == nil, let api, let allowed = try? await api.voiceAllowed(orgId: orgId) else { return }
    voice[orgId] = allowed
  }

  /// Sends a take, trying again on a blip (the same id makes a resend the same message); the recording is thrown away
  /// once it went or for good. True when the server took it; voice turned off in the workspace turns its microphone
  /// into writing.
  private func upload(_ take: VoiceTake, orgId: String, channelId: String) async -> Bool {
    defer { try? FileManager.default.removeItem(at: take.file) }
    guard let api, let audio = try? Data(contentsOf: take.file) else { return false }
    let language = session?.locale ?? Locale.preferredLanguages.first
    for attempt in 0..<3 {
      if attempt > 0 { try? await Task.sleep(nanoseconds: UInt64(attempt) * 1_500_000_000) }
      do {
        try await api.sendVoice(
          orgId: orgId, channelId: channelId, audio: audio, durationMs: take.durationMs, peaks: take.peaks,
          clientId: take.clientId, language: language)
        return true
      } catch WatchError.server(409) {
        withAnimation(.snappy) { voice[orgId] = false }
        return false
      } catch WatchError.offline {
        continue
      } catch WatchError.server(let status) where status >= 500 {
        continue
      } catch {
        return false
      }
    }
    return false
  }

  // MARK: Talking to an agent

  func talk(_ agentId: String) -> Talk { talks[agentId] ?? Talk(agentId: agentId) }

  func agent(_ id: String) -> WatchAgent? { snapshot.team.first { $0.id == id } }

  /// Your conversation with an agent, opened on the server the first time.
  private func conversation(with agent: WatchAgent) async throws -> String {
    if let known = channels[agent.id] { return known }
    guard let api else { throw WatchError.signedOut }
    let channel = try await api.conversation(orgId: agent.orgId, agentId: agent.id)
    channels[agent.id] = channel
    return channel
  }

  /// Sends `text` to the agent's conversation and follows its answer until it lands (at most three minutes).
  func say(_ text: String, to agent: WatchAgent) async {
    let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !words.isEmpty else { return }
    talks[agent.id] = Talk(agentId: agent.id, said: words, reply: "", phase: .sending)
    if demo {
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      talks[agent.id]?.phase = .working("running")
      return
    }
    guard let api else {
      talks[agent.id]?.phase = .failed
      return
    }
    do {
      let channel = try await conversation(with: agent)
      let sent = try await api.send(orgId: agent.orgId, channelId: channel, text: words)
      WKInterfaceDevice.current().play(.click)
      talks[agent.id]?.phase = .working("queued")
      await follow(sent, agent: agent, channel: channel)
    } catch {
      talks[agent.id]?.phase = .failed
    }
  }

  /// Sends a voice message to the agent's conversation: its words come with the message once they are heard, then
  /// its answer is followed as a written message's.
  func sayVoice(_ take: VoiceTake, to agent: WatchAgent) async {
    talks[agent.id] = Talk(agentId: agent.id, said: "", voiceMs: take.durationMs, reply: "", phase: .sending)
    if demo {
      try? await Task.sleep(nanoseconds: 1_200_000_000)
      talks[agent.id]?.phase = .working("running")
      return
    }
    guard let api, let channel = try? await conversation(with: agent),
      await upload(take, orgId: agent.orgId, channelId: channel)
    else {
      talks[agent.id]?.phase = .failed
      return
    }
    let deadline = Date().addingTimeInterval(VoiceLimits.wait(take.durationMs))
    while Date() < deadline, !Task.isCancelled {
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard let messages = try? await api.messages(orgId: agent.orgId, channelId: channel),
        let sent = messages.first(where: { $0.clientId == take.clientId })
      else { continue }
      withAnimation(.snappy) {
        talks[agent.id]?.said = sent.body
        talks[agent.id]?.phase = .working("queued")
      }
      await follow(sent, agent: agent, channel: channel)
      return
    }
    // Nothing was heard in it (or its words never came): the server dropped it.
    talks[agent.id]?.phase = .failed
  }

  /// Follows the agent's answer to `sent` until it lands (at most three minutes).
  private func follow(_ sent: ChatMessage, agent: WatchAgent, channel: String) async {
    guard let api else { return }
    let deadline = Date().addingTimeInterval(180)
    while Date() < deadline, !Task.isCancelled {
      try? await Task.sleep(nanoseconds: 1_500_000_000)
      guard let messages = try? await api.messages(orgId: agent.orgId, channelId: channel) else { continue }
      let status = messages.first { $0.id == sent.id }?.receipts?.handled?.first { $0.agentId == agent.id }?.status
      let replies = messages.filter {
        $0.author.type == "agent" && $0.author.id == agent.id && $0.createdAt > sent.createdAt
      }
      let reply = replies.map(\.body).joined(separator: "\n\n")
      let done = status == nil || status == "done" || status == "failed" || status == "canceled"
      if !reply.isEmpty {
        talks[agent.id]?.reply = reply
      }
      if done, !reply.isEmpty {
        withAnimation(.snappy) { talks[agent.id]?.phase = .answered }
        WKInterfaceDevice.current().play(.notification)
        return
      }
      if status == "failed" || status == "canceled" {
        talks[agent.id]?.phase = .failed
        return
      }
      if let status, talks[agent.id]?.phase != .working(status) {
        withAnimation(.snappy) { talks[agent.id]?.phase = .working(status) }
        if status == "waiting_approval" { await refresh() }
      }
    }
    if talks[agent.id]?.reply.isEmpty == false {
      talks[agent.id]?.phase = .answered
    }
  }
}
