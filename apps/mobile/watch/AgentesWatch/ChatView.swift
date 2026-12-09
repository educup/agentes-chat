import SwiftUI

/// A conversation on the wrist: its latest messages, the newest at the bottom (who wrote each over their first one,
/// yours on the right), read while it is open, and an answer in a voice message or written (dictation, Scribble or the
/// keyboard: the system's text input). It reads again every few seconds while open, so an answer shows as it lands.
struct ChatView: View {
  @Environment(WatchStore.self) private var store
  var orgId: String
  var channelId: String
  /// A DM with a person: drawn big while the conversation has nothing yet.
  var person: WatchPerson? = nil

  var body: some View {
    let state = store.chats[channelId] ?? ChatState()
    let summary = store.snapshot.chats.first { $0.id == channelId }
    let thread = state.thread
    let agentLook = summary?.with?.type == "agent" ? summary?.with?.look : nil
    let title = thread?.name ?? summary?.name ?? person?.name ?? ""
    ScrollView {
      LazyVStack(alignment: .leading, spacing: 6) {
        if let thread {
          if thread.messages.isEmpty && state.sending.isEmpty && state.voices.isEmpty {
            Empty(person: person, summary: summary)
          }
          ForEach(Array(thread.messages.enumerated()), id: \.element.id) { index, message in
            let before = index > 0 ? thread.messages[index - 1] : nil
            MessageRow(
              message: message,
              // Who wrote it shows over their first message in a row, or after a pause.
              headed: !message.mine
                && (before == nil || before?.author != message.author || message.at - (before?.at ?? 0) > 600_000))
          }
        } else if state.failed {
          Text("Can't reach the server")
            .font(Brand.line)
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(.top, 20)
        } else {
          ProgressView()
            .frame(maxWidth: .infinity)
            .padding(.top, 24)
        }
        ForEach(Array(state.sending.enumerated()), id: \.offset) { _, text in
          Mine(text: text, pending: true)
        }
        ForEach(state.voices, id: \.clientId) { _ in
          Mine(text: "", pending: true, media: "voice")
        }
        if state.sendFailed {
          Text("Didn't go through. Try again.")
            .font(Brand.small)
            .foregroundStyle(Palette.waiting)
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
        AnswerButtons(
          orgId: orgId, to: title, first: false,
          tint: agentLook.map { Palette.action($0.color) } ?? Palette.action("sky"),
          onVoice: { take in Task { await store.replyVoice(take, orgId: orgId, channelId: channelId) } },
          onText: { text in Task { await store.reply(text, orgId: orgId, channelId: channelId) } }
        )
        .padding(.top, 4)
      }
      .padding(.horizontal, Brand.edge)
    }
    .defaultScrollAnchor(.bottom)
    .navigationTitle(Text(title))
    .containerBackground(for: .navigation) {
      PixelSky(tones: agentLook.map { Palette.glow($0.color) } ?? Palette.night, reach: 0.34)
    }
    .task(id: channelId) {
      await store.loadChat(orgId: orgId, channelId: channelId, markRead: true)
      while !Task.isCancelled {
        try? await Task.sleep(for: .seconds(4))
        if Task.isCancelled { break }
        await store.loadChat(orgId: orgId, channelId: channelId, markRead: true)
      }
    }
  }
}

/// A DM with a person who has none with you yet: opened on the server, then shown.
struct DmOpener: View {
  @Environment(WatchStore.self) private var store
  var orgId: String
  var userId: String
  @State private var channelId: String?
  @State private var failed = false

  var body: some View {
    let person = store.snapshot.people.first { $0.orgId == orgId && $0.id == userId }
    Group {
      if let channelId {
        ChatView(orgId: orgId, channelId: channelId, person: person)
      } else {
        VStack(spacing: 8) {
          if let person {
            PersonFace(name: person.name, photo: person.photo, size: 56, presence: person.presence)
          }
          if failed {
            Text("Can't reach the server")
              .font(Brand.line)
              .foregroundStyle(.secondary)
          } else {
            ProgressView()
          }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .navigationTitle(Text(person?.name ?? ""))
        .containerBackground(for: .navigation) {
          PixelSky(tones: Palette.night, reach: 0.34)
        }
      }
    }
    .task {
      guard channelId == nil, let person else {
        if person == nil { failed = true }
        return
      }
      if let id = await store.dm(with: person) {
        channelId = id
      } else {
        failed = true
      }
    }
  }
}

/// A conversation with nothing in it yet: who it is with, big, and where they are.
private struct Empty: View {
  var person: WatchPerson?
  var summary: WatchChat?

  var body: some View {
    VStack(spacing: 6) {
      if let person {
        PersonFace(name: person.name, photo: person.photo, size: 56, presence: person.presence)
        Group {
          if let status = person.status { Text(status) } else { Text(presenceWords(person.presence)) }
        }
        .font(Brand.line)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
      } else if let summary {
        ChatFace(chat: summary, size: 48)
      }
    }
    .frame(maxWidth: .infinity)
    .padding(.vertical, 8)
  }
}

/// Someone else's message: their face and name over their first one in a row, then the words on a neutral card.
private struct MessageRow: View {
  var message: WatchMessage
  var headed: Bool

  var body: some View {
    if message.mine {
      Mine(text: message.text, pending: false, media: message.media, files: message.files)
    } else {
      VStack(alignment: .leading, spacing: 3) {
        if headed {
          HStack(spacing: 5) {
            AuthorFace(author: message.author, size: 18)
            Text(message.author.name)
              .font(Brand.small.weight(.semibold))
              .foregroundStyle(.white.opacity(0.85))
              .lineLimit(1)
            Text(message.date, format: .dateTime.hour().minute())
              .font(Brand.small)
              .foregroundStyle(.tertiary)
          }
          .padding(.top, 4)
        }
        Bubble(text: message.text, media: message.media, files: message.files, fill: Palette.card)
      }
      .frame(maxWidth: .infinity, alignment: .leading)
    }
  }
}

/// Yours: on the right, a lighter card; faded while it is on its way.
private struct Mine: View {
  var text: String
  var pending: Bool
  var media: String? = nil
  var files = 0

  var body: some View {
    HStack {
      Spacer(minLength: 24)
      Bubble(text: text, media: media, files: files, fill: Palette.cardPressed)
        .opacity(pending ? 0.6 : 1)
    }
  }
}

/// A message's words (markdown, inline), or what it is when it has none, and how many files came with it.
private struct Bubble: View {
  var text: String
  var media: String? = nil
  var files: Int
  var fill: Color

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      if text.isEmpty {
        Text(mediaWords(media))
          .italic()
          .foregroundStyle(.secondary)
      } else {
        Text(markdown(text))
      }
      if files > 0 {
        Label {
          files == 1 ? Text("1 file") : Text("\(files) files")
        } icon: {
          Image(systemName: "paperclip")
        }
        .font(Brand.small)
        .foregroundStyle(.secondary)
      }
    }
    .font(Brand.line)
    .fixedSize(horizontal: false, vertical: true)
    .padding(.horizontal, 10)
    .padding(.vertical, 7)
    .background(RoundedRectangle(cornerRadius: 14, style: .continuous).fill(fill))
  }

  private func markdown(_ text: String) -> AttributedString {
    (try? AttributedString(markdown: text, options: .init(interpretedSyntax: .inlineOnlyPreservingWhitespace)))
      ?? AttributedString(text)
  }
}

/// Who wrote a message: an agent's face on its tile, a person's photo or initial, an app's initial.
private struct AuthorFace: View {
  var author: WatchMessage.Author
  var size: CGFloat

  var body: some View {
    if author.type == "agent" {
      AgentFaceView(
        look: author.look ?? .sky, size: size, framed: true, live: false, seed: AgentEngine.seed(author.id ?? ""))
    } else {
      PersonFace(name: author.name, photo: author.photo, size: size)
    }
  }
}
