import SwiftUI
import WidgetKit

/// The complications and the Smart Stack card (ADR 0279): what waits on you first, how many agents are at work, their
/// faces. Each entry reads the server with the session the app keeps in the shared keychain, and falls back to the
/// app's last snapshot when it can't.
@main
struct AgentesWidgets: WidgetBundle {
  var body: some Widget {
    AgentsWidget()
  }
}

struct AgentsEntry: TimelineEntry {
  var date: Date
  var snapshot: WatchSnapshot
  var signedIn: Bool
  var relevance: TimelineEntryRelevance? {
    if !snapshot.waiting.isEmpty { return TimelineEntryRelevance(score: 100) }
    if !snapshot.working.isEmpty { return TimelineEntryRelevance(score: 40) }
    return TimelineEntryRelevance(score: 1)
  }
}

struct AgentsProvider: TimelineProvider {
  static let every: TimeInterval = 15 * 60

  func placeholder(in context: Context) -> AgentsEntry {
    AgentsEntry(date: Date(), snapshot: Self.sample, signedIn: true)
  }

  func getSnapshot(in context: Context, completion: @escaping (AgentsEntry) -> Void) {
    if context.isPreview {
      completion(placeholder(in: context))
      return
    }
    completion(AgentsEntry(date: Date(), snapshot: WatchKeychain.snapshot ?? .empty, signedIn: WatchKeychain.session != nil))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<AgentsEntry>) -> Void) {
    Task {
      let session = WatchKeychain.session
      var snapshot = WatchKeychain.snapshot ?? .empty
      if let session, let fresh = try? await WatchAPI(session: session).snapshot() {
        snapshot = fresh
        WatchKeychain.snapshot = fresh
      }
      let entry = AgentsEntry(date: Date(), snapshot: snapshot, signedIn: session != nil)
      completion(Timeline(entries: [entry], policy: .after(Date().addingTimeInterval(Self.every))))
    }
  }

  /// What the gallery shows before anything is read.
  static let sample: WatchSnapshot = {
    let now = Date().timeIntervalSince1970 * 1000
    let look = AgentLook(color: "violet", eyes: "round")
    let work = WatchItem(
      kind: "working", agentId: "a", agentName: "Iris", orgId: "o", where: "#", channelId: nil, threadId: nil,
      messageId: nil, since: now - 600_000, resumesAt: nil, line: "…", look: look, approval: nil)
    var second = work
    second.agentId = "b"
    second.look = AgentLook(color: "sky", eyes: "dots")
    return WatchSnapshot(v: 1, at: now, now: [work, second], team: [], orgs: [])
  }()
}

struct AgentsWidget: Widget {
  var body: some WidgetConfiguration {
    StaticConfiguration(kind: "agents", provider: AgentsProvider()) { entry in
      AgentsWidgetView(entry: entry)
        .containerBackground(for: .widget) { Color.clear }
    }
    .configurationDisplayName(Text("Agents"))
    .description(Text("The agents at work and what waits on you."))
    .supportedFamilies([.accessoryCircular, .accessoryRectangular, .accessoryInline, .accessoryCorner])
  }
}

struct AgentsWidgetView: View {
  @Environment(\.widgetFamily) private var family
  var entry: AgentsEntry

  var body: some View {
    let snapshot = entry.snapshot
    switch family {
    case .accessoryCircular: Circular(snapshot: snapshot)
    case .accessoryRectangular: Rectangular(snapshot: snapshot, signedIn: entry.signedIn)
    case .accessoryInline: Inline(snapshot: snapshot)
    default: Corner(snapshot: snapshot)
    }
  }
}

/// The face that leads: the first agent waiting on you, else the first at work, else the team's first.
private func leading(_ snapshot: WatchSnapshot) -> (look: AgentLook, seed: Double, mode: FaceMode) {
  if let w = snapshot.waiting.first { return (w.look, AgentEngine.seed(w.agentId), .think) }
  if let w = snapshot.working.first { return (w.look, AgentEngine.seed(w.agentId), .run) }
  if let a = snapshot.team.first { return (a.look, AgentEngine.seed(a.id), .idle) }
  return (.sky, 3, .idle)
}

/// Round: the leading face, and how many wait on you (warm) or work.
private struct Circular: View {
  var snapshot: WatchSnapshot

  var body: some View {
    let lead = leading(snapshot)
    let waiting = snapshot.waiting.count
    let working = snapshot.working.count
    ZStack {
      AccessoryWidgetBackground()
      VStack(spacing: 0) {
        AgentFaceStill(look: lead.look, size: 24, mode: lead.mode, seed: lead.seed)
        if waiting > 0 {
          Text("\(waiting)")
            .font(.system(size: 13, weight: .semibold))
            .foregroundStyle(Palette.waiting)
            .widgetAccentable()
        } else if working > 0 {
          Text("\(working)")
            .font(.system(size: 13, weight: .semibold))
        }
      }
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(Text(summary(snapshot)))
  }
}

/// Wide: what waits on you first (or the count at work) over the faces at work.
private struct Rectangular: View {
  var snapshot: WatchSnapshot
  var signedIn: Bool

  var body: some View {
    let waiting = snapshot.waiting
    let working = snapshot.working
    VStack(alignment: .leading, spacing: 2) {
      Text(verbatim: WatchBrand.name)
        .font(.system(size: 13, weight: .semibold))
        .widgetAccentable()
      if !signedIn {
        Text("Open \(WatchBrand.name) on your iPhone")
          .font(.system(size: 13))
          .lineLimit(2)
      } else if let first = waiting.first {
        Text(askLine(first))
          .font(.system(size: 13))
          .foregroundStyle(Palette.waiting)
          .lineLimit(2)
      } else if let first = working.first {
        Text(first.line)
          .font(.system(size: 13))
          .lineLimit(1)
      } else {
        Text("All caught up")
          .font(.system(size: 13))
      }
      if !working.isEmpty {
        HStack(spacing: 3) {
          ForEach(working.prefix(4)) { item in
            AgentFaceStill(look: item.look, size: 16, mode: .run, framed: true, seed: AgentEngine.seed(item.agentId))
          }
          Text("\(working.count) working")
            .font(.system(size: 12))
            .foregroundStyle(.secondary)
        }
      }
    }
    .frame(maxWidth: .infinity, alignment: .leading)
  }
}

/// One line of text by the time.
private struct Inline: View {
  var snapshot: WatchSnapshot

  var body: some View {
    Text(summary(snapshot))
  }
}

/// In a corner: the leading face, the count curved along the edge.
private struct Corner: View {
  var snapshot: WatchSnapshot

  var body: some View {
    let lead = leading(snapshot)
    AgentFaceStill(look: lead.look, size: 26, mode: lead.mode, seed: lead.seed)
      .widgetLabel {
        Text(summary(snapshot))
      }
  }
}

private func askLine(_ item: WatchItem) -> LocalizedStringKey {
  switch item.kind {
  case "approval": return "\(item.agentName) asks for approval"
  case "question": return "\(item.agentName) asks you something"
  default: return "\(item.agentName) needs a secret"
  }
}

private func summary(_ snapshot: WatchSnapshot) -> LocalizedStringKey {
  let waiting = snapshot.waiting.count
  let working = snapshot.working.count
  if waiting > 0 && working > 0 { return "\(waiting) waiting · \(working) working" }
  if waiting > 0 { return "\(waiting) waiting on you" }
  if working > 0 { return "\(working) working" }
  return "All caught up"
}
