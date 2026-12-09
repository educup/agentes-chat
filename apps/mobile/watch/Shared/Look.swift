import SwiftUI

// The agent's colors, from the one engine every app draws agents with (packages/ui/src/agent/engine.js): the presets'
// [top, bottom], a custom color's pair, the five body tones, the tile's sky and the action fill. Same numbers, same
// rounding, so a face on the wrist is the face on the phone.

/// A color as 0...255 channels, mixed and rounded the way the engine's `mixHex` does.
struct RGB: Hashable {
  var r: Double
  var g: Double
  var b: Double

  init(_ r: Double, _ g: Double, _ b: Double) {
    self.r = r
    self.g = g
    self.b = b
  }

  /// "#rrggbb" (anything else is the engine's sky bottom).
  init(hex: String) {
    var s = hex.trimmingCharacters(in: .whitespaces)
    if s.hasPrefix("#") { s.removeFirst() }
    guard s.count >= 6, let n = UInt32(s.prefix(6), radix: 16) else {
      self.init(0, 99, 209)
      return
    }
    self.init(Double((n >> 16) & 255), Double((n >> 8) & 255), Double(n & 255))
  }

  static let black = RGB(0, 0, 0)
  static let white = RGB(255, 255, 255)

  /// `self` → `other` by `k`, each channel rounded (the engine's `mixHex`).
  func mix(_ other: RGB, _ k: Double) -> RGB {
    RGB(
      (r + (other.r - r) * k).rounded(),
      (g + (other.g - g) * k).rounded(),
      (b + (other.b - b) * k).rounded()
    )
  }

  var color: Color { Color(.sRGB, red: r / 255, green: g / 255, blue: b / 255, opacity: 1) }

  /// WCAG relative luminance.
  var luminance: Double {
    func lin(_ c: Double) -> Double {
      let x = c / 255
      return x <= 0.03928 ? x / 12.92 : pow((x + 0.055) / 1.055, 2.4)
    }
    return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b)
  }

  func contrast(_ other: RGB) -> Double {
    let a = luminance
    let b = other.luminance
    return (max(a, b) + 0.05) / (min(a, b) + 0.05)
  }
}

/// An agent's look: its color (a preset or "#rrggbb"), eye style and accessory (`AccessoryArt`).
struct AgentLook: Codable, Hashable {
  var color: String
  var eyes: String
  /// "none", or the accessory it wears ("hat", "crown"…); absent from a server before it was sent.
  var accessory: String? = nil

  static let sky = AgentLook(color: "sky", eyes: "round")
}

enum Palette {
  /// Top and bottom of each preset (`AGENT_GRADIENTS`).
  static let presets: [String: (String, String)] = [
    "sky": ("#8cc3ff", "#0063d1"),
    "indigo": ("#7d8bff", "#3f4fd6"),
    "violet": ("#ae8cf7", "#6e45d1"),
    "rose": ("#f58aa6", "#c9406a"),
    "amber": ("#f3c25c", "#c07d0b"),
    "green": ("#5fcf8b", "#1f8a4c"),
    "teal": ("#4cd0c0", "#0f8f86"),
    "graphite": ("#9a9a95", "#4a4a47"),
  ]

  /// The night the sky over the team is drawn from (`TEAM_NIGHT`), deep first.
  static let night: [RGB] = [
    "#050814", "#070c1e", "#0a122e", "#0e1a43", "#13245a", "#182f73", "#203f8f", "#2b53ad",
  ].map { RGB(hex: $0) }

  /// A star in the pixel sky (the sky's lightest tone).
  static let star = RGB(hex: "#eef7ff")
  /// The dark surface the tile's sky mixes into (`avatarSkyTones`).
  static let surface = RGB(hex: "#1c1c1b")
  /// "Esperando você": the warm tone a request waiting on the person reads in.
  static let waiting = Color(.sRGB, red: 0xf3 / 255, green: 0xc2 / 255, blue: 0x5c / 255, opacity: 1)
  /// A card on the black ground: neutral, never tinted.
  static let card = Color(white: 0.13)
  static let cardPressed = Color(white: 0.2)

  private static var cache: [String: (RGB, RGB)] = [:]
  private static let lock = NSLock()

  /// [top, bottom] of a color: a preset, a custom "#rrggbb" (`customGradient`), or sky.
  static func gradient(_ color: String) -> (top: RGB, bottom: RGB) {
    if let p = presets[color] { return (RGB(hex: p.0), RGB(hex: p.1)) }
    let key = color.lowercased()
    guard key.count == 7, key.hasPrefix("#"), UInt32(key.dropFirst(), radix: 16) != nil else {
      let sky = presets["sky"]!
      return (RGB(hex: sky.0), RGB(hex: sky.1))
    }
    lock.lock()
    defer { lock.unlock() }
    if let hit = cache[key] { return hit }
    let pair = custom(key)
    cache[key] = pair
    return pair
  }

  /// Five body tones, deep (0) to light (4) (`bodyTones`).
  static func tones(_ color: String) -> [RGB] {
    let (top, bottom) = gradient(color)
    return [bottom.mix(.black, 0.38), bottom, bottom.mix(top, 0.5), top, top.mix(.white, 0.5)]
  }

  /// The fill of an agent's main action ("Aprovar"): its deep tone, darkened until white reads on it (`actionTone`).
  static func action(_ color: String) -> RGB {
    let deep = gradient(color).bottom
    var tone = deep
    var k = 0.05
    while k <= 1, tone.contrast(.white) < 4.5 {
      tone = deep.mix(.black, k)
      k += 0.05
    }
    return tone
  }

  /// The tile's own sky on a dark ground: [top, bottom] (`avatarSkyTones`).
  static func tileSky(_ color: String) -> (top: RGB, bottom: RGB) {
    let deep = gradient(color).bottom
    return (deep.mix(surface, 0.78), deep.mix(surface, 0.55))
  }

  /// An agent's own glow over black, deep to light (`glowTones`): its backdrop on a screen about it.
  static func glow(_ color: String) -> [RGB] {
    let (top, bottom) = gradient(color)
    let ground = RGB.black
    return [ground, ground.mix(bottom, 0.2), ground.mix(bottom, 0.45), ground.mix(bottom, 0.72), bottom, bottom.mix(top, 0.5)]
  }

  // MARK: A custom color's pair (`customGradient`)

  private static func hsv(_ c: RGB) -> (Double, Double, Double) {
    let r = c.r / 255
    let g = c.g / 255
    let b = c.b / 255
    let mx = max(r, g, b)
    let d = mx - min(r, g, b)
    var h = 0.0
    if d != 0 {
      if mx == r {
        h = ((g - b) / d).truncatingRemainder(dividingBy: 6)
      } else if mx == g {
        h = (b - r) / d + 2
      } else {
        h = (r - g) / d + 4
      }
    }
    return ((h * 60 + 360).truncatingRemainder(dividingBy: 360), mx == 0 ? 0 : d / mx, mx)
  }

  private static func fromHsv(_ h: Double, _ s: Double, _ v: Double) -> RGB {
    func f(_ n: Double) -> Double {
      let k = (n + h / 60).truncatingRemainder(dividingBy: 6)
      return v - v * s * max(0, min(k, 4 - k, 1))
    }
    return RGB((f(5) * 255).rounded(), (f(3) * 255).rounded(), (f(1) * 255).rounded())
  }

  private static func hsl(_ c: RGB) -> (Double, Double, Double) {
    let (h, s, v) = hsv(c)
    let l = v * (1 - s / 2)
    return (h, l == 0 || l == 1 ? 0 : (v - l) / min(l, 1 - l), l)
  }

  private static func fromHsl(_ h: Double, _ s: Double, _ l: Double) -> RGB {
    let v = l + s * min(l, 1 - l)
    return fromHsv(h, v == 0 ? 0 : 2 * (1 - l / v), v)
  }

  private static func custom(_ hex: String) -> (RGB, RGB) {
    let (h, s, l0) = hsl(RGB(hex: hex))
    var l = max(0.28, min(0.55, l0))
    var bottom = fromHsl(h, s, l)
    while bottom.luminance > 0.28, l > 0.2 {
      l -= 0.01
      bottom = fromHsl(h, s, l)
    }
    var lt = min(0.78, l + 0.26)
    var top = fromHsl(h, s, lt)
    while top.luminance > 0.59 || bottom.mix(top, 0.5).luminance > 0.405, lt > l {
      lt -= 0.01
      top = fromHsl(h, s, lt)
    }
    return (top, bottom)
  }
}

/// The ordered 4×4 dither every sky and body uses (`BAYER`).
enum Dither {
  static let bayer: [Double] = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map { (Double($0) + 0.5) / 16 }

  static func at(_ x: Int, _ y: Int) -> Double { bayer[(x & 3) + (y & 3) * 4] }
}

/// The two brand fonts the app bundles, and the type sizes it keeps to (two weights: regular and semibold).
enum Brand {
  /// Big numbers only (the count on the sky): Doto, the wordmark's pixel face.
  static func count(_ size: CGFloat) -> Font { .custom("DotoRounded-SemiBold", fixedSize: size) }
  /// The wordmark.
  static func wordmark(_ size: CGFloat) -> Font { .custom("FunnelDisplay-Light", fixedSize: size) }

  static let title = Font.system(size: 17, weight: .semibold)
  static let name = Font.system(size: 15, weight: .semibold)
  static let body = Font.system(size: 15)
  static let line = Font.system(size: 13)
  static let small = Font.system(size: 12)

  /// How far a screen's content keeps from the display's sides: in line with the back button, and clear of the page
  /// indicator on the right.
  static let edge: CGFloat = 10
}
