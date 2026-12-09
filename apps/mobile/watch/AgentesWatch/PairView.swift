import SwiftUI

/// Before the iPhone has handed its session over: a face forming out of the night sky, and how to bring the watch in.
struct PairView: View {
  @State private var since = Date()
  @State private var asked = false

  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        AgentFaceView(look: .sky, size: 64, mode: .think, seed: 3, formingSince: since)
          .padding(.top, 8)
        Text(verbatim: "EducUp Chat")
          .font(Brand.wordmark(22))
          .foregroundStyle(.white)
        Text("Open EducUp Chat on your iPhone and sign in. The watch comes in with it.")
          .font(Brand.line)
          .foregroundStyle(.secondary)
          .multilineTextAlignment(.center)
          .fixedSize(horizontal: false, vertical: true)
        Button {
          asked = true
          PhoneLink.shared.ask()
          Task {
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            asked = false
          }
        } label: {
          Text(asked ? "Asking your iPhone…" : "Try again")
            .frame(maxWidth: .infinity)
        }
        .disabled(asked)
      }
      .padding(.horizontal, Brand.edge)
    }
    .containerBackground(for: .navigation) {
      PixelSky(tones: Palette.night, reach: 0.7, stars: true)
    }
    .onAppear { PhoneLink.shared.ask() }
  }
}
