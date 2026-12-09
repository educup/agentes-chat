import SwiftUI

/// Shows Vilin and the pairing instructions until the iPhone hands over its session.
struct PairView: View {
  @State private var asked = false

  var body: some View {
    ScrollView {
      VStack(spacing: 10) {
        Image("Vilin")
          .resizable()
          .scaledToFit()
          .frame(width: 64, height: 64)
          .accessibilityHidden(true)
          .padding(.top, 8)
        Text(verbatim: WatchBrand.name)
          .font(Brand.wordmark(22))
          .foregroundStyle(.white)
        Text("Open \(WatchBrand.name) on your iPhone and sign in. The watch comes in with it.")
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
