import AVFoundation
import SwiftUI
import WatchKit

// Voice messages from the wrist (ADR 0100, ADR 0279): recorded on the watch and sent as the phone sends them, so an
// agent hears them as it hears the phone's. Writing (the system's text input: dictation, Scribble or the keyboard)
// stays one tap away, and is the only way where the workspace takes no voice messages.

/// A take ready to send: the recording, how long it lasts, its wave (0 to 1) and the id it goes with.
struct VoiceTake: Equatable {
  var file: URL
  var durationMs: Int
  var peaks: [Double]
  var clientId: String
}

/// A voice message sent from the wrist whose message hasn't come yet (its words are being heard).
struct PendingVoice: Equatable {
  var clientId: String
  var durationMs: Int
  var at: Date
}

enum VoiceLimits {
  /// The shortest take sent (the apps' `VOICE_MIN_MS`).
  static let minMs = 700
  /// The longest (`VOICE_MAX_MS`): recording stops there.
  static let maxMs = 5 * 60_000
  /// How long a sent take waits for its message (its words take longer the longer it is) before the wrist says it
  /// didn't come: nothing was heard in it.
  static func wait(_ durationMs: Int) -> TimeInterval { 90 + Double(durationMs) / 1000 }
}

/// A level from 0 to 1 from the recorder's decibels (-160 to 0), the phone's `levelOf`: below -50 is silence.
func voiceLevel(_ db: Float) -> Double {
  guard db.isFinite else { return 0.04 }
  return min(1, max(0.04, (Double(db) + 50) / 50))
}

/// `levels` in `n` bars, each the loudest of its stretch, so a short word stays visible (the phone's `peaksOf`).
func voicePeaks(_ levels: [Double], n: Int = 48) -> [Double] {
  let rounded = { (level: Double) in (level * 1000).rounded() / 1000 }
  guard levels.count > n else { return levels.map(rounded) }
  return (0..<n).map { i in
    let from = i * levels.count / n
    let to = max(from + 1, (i + 1) * levels.count / n)
    return rounded(levels[from..<to].max() ?? 0)
  }
}

/// How long a take lasts, as a clock reads it ("0:07").
func voiceClock(_ seconds: Double) -> String {
  let whole = max(0, Int(seconds))
  return String(format: "%d:%02d", whole / 60, whole % 60)
}

/// The microphone, for one take: AAC in an .m4a (the phone's format), its level read every 50 ms for the live wave.
@Observable
@MainActor
final class VoiceRecorder {
  enum State: Equatable {
    case starting
    case recording
    /// Stopped and kept (the app went to the background, or the take reached its longest): to send or delete.
    case stopped
    /// The microphone is off for the app.
    case denied
    case failed
  }

  var state: State = .starting
  var levels: [Double] = []
  /// Seconds recorded.
  var elapsed: Double = 0

  @ObservationIgnored private var recorder: AVAudioRecorder?
  @ObservationIgnored private var ticker: Task<Void, Never>?
  private let file = FileManager.default.temporaryDirectory.appendingPathComponent("voice-\(UUID().uuidString).m4a")
  private let demo: Bool

  init(demo: Bool = false) {
    self.demo = demo
  }

  /// Long enough to send (and still there).
  var canSend: Bool {
    (state == .recording || state == .stopped) && elapsed * 1000 >= Double(VoiceLimits.minMs)
  }

  func start() async {
    guard state == .starting else { return }
    if demo {
      // The screenshots' take: seven seconds of someone talking, no microphone.
      levels = (0..<140).map { i in
        let x = Double(i)
        return min(1, max(0.04, 0.35 + 0.3 * sin(x * 0.37) + 0.25 * sin(x * 1.13 + 1) * sin(x * 0.11)))
      }
      elapsed = 7.4
      state = .recording
      return
    }
    guard await Self.permission() else {
      state = .denied
      return
    }
    do {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.record, mode: .default)
      try session.setActive(true)
      let recorder = try AVAudioRecorder(
        url: file,
        settings: [
          AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
          AVSampleRateKey: 22_050,
          AVNumberOfChannelsKey: 1,
          AVEncoderBitRateKey: 32_000,
        ])
      recorder.isMeteringEnabled = true
      guard recorder.record(forDuration: Double(VoiceLimits.maxMs) / 1000) else {
        state = .failed
        try? session.setActive(false, options: .notifyOthersOnDeactivation)
        return
      }
      self.recorder = recorder
      state = .recording
      WKInterfaceDevice.current().play(.start)
      ticker = Task { [weak self] in
        while !Task.isCancelled {
          try? await Task.sleep(nanoseconds: 50_000_000)
          self?.sample()
        }
      }
    } catch {
      state = .failed
      try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
    }
  }

  private func sample() {
    guard state == .recording, let recorder else { return }
    // At its longest the recorder stops by itself: the take is kept, to send.
    guard recorder.isRecording else {
      stop()
      return
    }
    recorder.updateMeters()
    levels.append(voiceLevel(recorder.averagePower(forChannel: 0)))
    elapsed = recorder.currentTime
  }

  /// Stops recording and keeps the take.
  func stop() {
    guard state == .recording else { return }
    ticker?.cancel()
    ticker = nil
    if let recorder, recorder.isRecording {
      elapsed = recorder.currentTime
      recorder.stop()
    }
    if !demo { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    state = .stopped
  }

  /// The take to send, once stopped; nil when it is too short to be one.
  func finish() -> VoiceTake? {
    guard canSend else { return nil }
    stop()
    let ms = min(VoiceLimits.maxMs, Int((elapsed * 1000).rounded()))
    return VoiceTake(file: file, durationMs: ms, peaks: voicePeaks(levels), clientId: UUID().uuidString.lowercased())
  }

  /// Throws the take away.
  func discard() {
    ticker?.cancel()
    ticker = nil
    if let recorder {
      if recorder.isRecording { recorder.stop() }
      recorder.deleteRecording()
    }
    recorder = nil
    if !demo { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    state = .stopped
    levels = []
    elapsed = 0
  }

  private static func permission() async -> Bool {
    switch AVAudioApplication.shared.recordPermission {
    case .granted: return true
    case .denied: return false
    default:
      return await withCheckedContinuation { done in
        AVAudioApplication.requestRecordPermission { done.resume(returning: $0) }
      }
    }
  }
}

/// The live wave on the wave's grid (ADR 0100, the phone's `wavePaths` live): square cells of 4, columns 6 apart, the
/// newest at the right edge, each column as tall as its level and centered; a taller column's ends a shade dimmer.
struct LiveWave: View {
  var levels: [Double]
  var color: Color = .white

  static let cell = 4.0
  static let pitch = 6.0

  var body: some View {
    Canvas { ctx, size in
      let rows = max(1, Int(size.height / Self.cell))
      let count = max(1, Int((size.width + Self.pitch - Self.cell) / Self.pitch))
      let shown = levels.suffix(count)
      let start = size.width - Double(shown.count) * Self.pitch + (Self.pitch - Self.cell)
      let top0 = (size.height - Double(rows) * Self.cell) / 2
      var inner = Path()
      var edge = Path()
      for (i, level) in shown.enumerated() {
        let cells = max(1, min(rows, Int((level * Double(rows)).rounded())))
        let top = Int((Double(rows - cells) / 2).rounded())
        let x = start + Double(i) * Self.pitch
        for c in 0..<cells {
          let rect = CGRect(x: x, y: top0 + Double(top + c) * Self.cell, width: Self.cell, height: Self.cell)
          if cells > 2 && (c == 0 || c == cells - 1) { edge.addRect(rect) } else { inner.addRect(rect) }
        }
      }
      ctx.fill(inner, with: .color(color))
      ctx.fill(edge, with: .color(color.opacity(0.55)))
    }
    .accessibilityHidden(true)
  }
}

/// Recording a voice message: it starts as the screen opens, with the time and the live wave; Send stops it and sends
/// it, the bin throws it away (as does closing the screen). Where the microphone can't be used, it says why and offers
/// to write instead.
struct RecordView: View {
  var to: String
  var tint: RGB
  var onSend: (VoiceTake) -> Void
  var onText: (String) -> Void

  @Environment(\.dismiss) private var dismiss
  @Environment(\.scenePhase) private var phase
  @State private var recorder: VoiceRecorder
  @State private var sent = false

  init(to: String, tint: RGB, demo: Bool, onSend: @escaping (VoiceTake) -> Void, onText: @escaping (String) -> Void) {
    self.to = to
    self.tint = tint
    self.onSend = onSend
    self.onText = onText
    _recorder = State(initialValue: VoiceRecorder(demo: demo))
  }

  var body: some View {
    VStack(spacing: 10) {
      switch recorder.state {
      case .denied, .failed:
        Image(systemName: "mic.slash")
          .font(.system(size: 26))
          .foregroundStyle(.secondary)
        Group {
          if recorder.state == .denied {
            Text("Turn on the microphone for \(WatchBrand.name) in your watch's Settings, under Privacy & Security.")
          } else {
            Text("Couldn't record.")
          }
        }
        .font(Brand.line)
        .foregroundStyle(.secondary)
        .multilineTextAlignment(.center)
        TextFieldLink(prompt: Text("Message \(to)")) {
          Label("Write", systemImage: "keyboard")
            .foregroundStyle(.white)
            .frame(maxWidth: .infinity)
        } onSubmit: { text in
          sent = true
          onText(text)
          dismiss()
        }
        .tint(tint.color)
      case .starting:
        ProgressView()
          .frame(maxHeight: .infinity)
      case .recording, .stopped:
        Spacer(minLength: 0)
        HStack(spacing: 6) {
          Circle()
            .fill(recorder.state == .recording ? Color.red : Color.secondary)
            .frame(width: 8, height: 8)
          Text(verbatim: voiceClock(recorder.elapsed))
            .font(Brand.title.monospacedDigit())
        }
        .accessibilityElement(children: .combine)
        .accessibilityLabel(recorder.state == .recording ? Text("Recording") : Text("Voice message"))
        LiveWave(levels: recorder.levels)
          .frame(height: 40)
        Spacer(minLength: 0)
        HStack(spacing: 8) {
          Button {
            recorder.discard()
            dismiss()
          } label: {
            Image(systemName: "trash")
          }
          .frame(width: 56)
          .accessibilityLabel(Text("Delete"))
          Button {
            guard let take = recorder.finish() else { return }
            sent = true
            WKInterfaceDevice.current().play(.click)
            onSend(take)
            dismiss()
          } label: {
            Label("Send", systemImage: "arrow.up")
              .foregroundStyle(.white)
              .frame(maxWidth: .infinity)
          }
          .tint(tint.color)
          .disabled(!recorder.canSend)
        }
      }
    }
    .padding(.horizontal, Brand.edge)
    .navigationTitle(Text(to))
    .task { await recorder.start() }
    // Away from the screen the take stops and waits, kept, to be sent or deleted.
    .onChange(of: phase) { _, now in
      if now == .background { recorder.stop() }
    }
    .onDisappear {
      if !sent { recorder.discard() }
    }
  }
}

/// How to answer from the wrist: a voice message first (the microphone; on watchOS 11 the double tap), writing beside
/// it (the system's text input). Where the workspace takes no voice messages, writing alone.
struct AnswerButtons: View {
  @Environment(WatchStore.self) private var store
  var orgId: String
  /// Who or where it goes: the recording screen's title and the text input's prompt.
  var to: String
  var first: Bool
  var tint: RGB
  var onVoice: (VoiceTake) -> Void
  var onText: (String) -> Void

  @State private var recording = false

  var body: some View {
    Group {
      if store.voice[orgId] == false {
        write(Label(first ? "Write" : "Reply", systemImage: "keyboard").frame(maxWidth: .infinity))
      } else {
        HStack(spacing: 6) {
          speak
          write(Image(systemName: "keyboard"))
            .frame(width: 50)
            .accessibilityLabel(Text("Write"))
        }
      }
    }
    .tint(tint.color)
    .task(id: orgId) { await store.checkVoice(orgId) }
    .sheet(isPresented: $recording) {
      NavigationStack {
        RecordView(to: to, tint: tint, demo: store.demo, onSend: onVoice, onText: onText)
      }
    }
    .onAppear {
      #if DEBUG
        if Demo.scene == "record" { recording = true }
      #endif
    }
  }

  @ViewBuilder private var speak: some View {
    let button = Button {
      recording = true
    } label: {
      Label(first ? "Speak" : "Reply", systemImage: "mic.fill")
        .foregroundStyle(.white)
        .frame(maxWidth: .infinity)
    }
    if #available(watchOS 11.0, *) {
      button.handGestureShortcut(.primaryAction)
    } else {
      button
    }
  }

  private func write(_ label: some View) -> some View {
    TextFieldLink(prompt: Text("Message \(to)")) {
      label.foregroundStyle(.white)
    } onSubmit: { text in
      onText(text)
    }
  }
}
