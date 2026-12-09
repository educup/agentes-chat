import SwiftUI

// The agent, drawn on the wrist from the engine's rules (packages/ui/src/agent/engine.js): the body (a square with
// three round corners and the cut one at the bottom left) in its color's dither, light at the top left and deep at the
// bottom right, white pill eyes, its pixel accessory (`Accessories.swift`), the idle life (looking around, blinking,
// breathing), the pseudo-3D turn, and the body forming from the sky's pixels.

enum EyeKind { case pill, arc, lid, cup, spiral, heart, star, cross, ring, slant }

enum FaceExpression: String, CaseIterable {
  case closed, happy, dizzy, heart, star, cross, surprised, angry, wink
}

struct EyeShape {
  var x: Double
  var y: Double
  var w: Double
  var h: Double
  var kind: EyeKind
  var side: Int
}

struct Pose {
  var writing = false
  var blink = false
  var look: (Double, Double) = (0, 0)
  var turn: (Double, Double) = (0, 0)
  var squash = 0.0
  var expression: FaceExpression? = nil
}

/// How a face moves: idle (looks around, now and then happy or a wink), at work (eyes as dashes, words arriving),
/// thinking (looks up and aside), resting (eyes closed), or glad (happy eyes, after an approval).
enum FaceMode { case idle, run, think, rest, glad }

enum AgentEngine {
  static let radius = 0.29
  static let cut = 0.054
  static let eyeX = [0.375, 0.625]

  private struct Eye {
    var w: Double
    var h: Double
    var cy: Double
    var kind: EyeKind = .pill
  }

  private static let styles: [String: Eye] = [
    "round": Eye(w: 0.093, h: 0.27, cy: 0.465),
    "dots": Eye(w: 0.093, h: 0.12, cy: 0.48),
    "wide": Eye(w: 0.12, h: 0.33, cy: 0.46),
    "happy": Eye(w: 0.15, h: 0.09, cy: 0.45, kind: .arc),
    "sleepy": Eye(w: 0.13, h: 0.07, cy: 0.52, kind: .lid),
  ]
  private static let writingEye = Eye(w: 0.15, h: 0.065, cy: 0.52)
  private static let expressions: [FaceExpression: (Eye, Eye?)] = [
    .closed: (Eye(w: 0.17, h: 0.08, cy: 0.5, kind: .cup), nil),
    .happy: (Eye(w: 0.17, h: 0.1, cy: 0.45, kind: .arc), nil),
    .dizzy: (Eye(w: 0.23, h: 0.23, cy: 0.465, kind: .spiral), nil),
    .heart: (Eye(w: 0.2, h: 0.19, cy: 0.465, kind: .heart), nil),
    .star: (Eye(w: 0.22, h: 0.22, cy: 0.465, kind: .star), nil),
    .cross: (Eye(w: 0.16, h: 0.16, cy: 0.465, kind: .cross), nil),
    .surprised: (Eye(w: 0.17, h: 0.23, cy: 0.46, kind: .ring), nil),
    .angry: (Eye(w: 0.12, h: 0.22, cy: 0.48, kind: .slant), nil),
    .wink: (Eye(w: 0.093, h: 0.27, cy: 0.465), Eye(w: 0.17, h: 0.08, cy: 0.5, kind: .cup)),
  ]

  /// Dither cells per side for a body of `px` points (`ditherCells`).
  static func cells(_ px: Double) -> Int {
    px <= 20 ? 8 : px <= 28 ? 10 : px <= 40 ? 14 : px <= 64 ? 18 : px <= 160 ? 22 : 26
  }

  /// Tone index (0...4) of cell (x, y) of an n×n body; `turn` moves the light (`toneAt`).
  static func tone(_ x: Int, _ y: Int, _ n: Int, _ turn: (Double, Double)) -> Int {
    let u = (Double(x) + 0.5) / Double(n)
    let v = (Double(y) + 0.5) / Double(n)
    let f = 0.92 - 0.75 * v - 0.12 * u - 0.16 * turn.0 * (u - 0.5) - 0.12 * turn.1 * (v - 0.5)
    let k = max(0, min(4, f * 4))
    let lo = floor(k)
    return min(4, Int(k - lo > Dither.at(x, y) ? lo + 1 : lo))
  }

  static func inBody(_ u: Double, _ v: Double) -> Bool {
    let r = radius
    let c = cut
    if u < 0 || u > 1 || v < 0 || v > 1 { return false }
    if u < r, v < r { return pow(u - r, 2) + pow(v - r, 2) <= r * r }
    if u > 1 - r, v < r { return pow(u - 1 + r, 2) + pow(v - r, 2) <= r * r }
    if u > 1 - r, v > 1 - r { return pow(u - 1 + r, 2) + pow(v - 1 + r, 2) <= r * r }
    if u < c, v > 1 - c { return pow(u - c, 2) + pow(v - 1 + c, 2) <= c * c }
    return true
  }

  /// A rounded rectangle with its own radius at each corner (top left, top right, bottom right, bottom left).
  static func roundedRect(_ rect: CGRect, _ radii: (Double, Double, Double, Double)) -> Path {
    let half = min(rect.width, rect.height) / 2
    let tl = min(radii.0, half)
    let tr = min(radii.1, half)
    let br = min(radii.2, half)
    let bl = min(radii.3, half)
    var p = Path()
    p.move(to: CGPoint(x: rect.minX + tl, y: rect.minY))
    p.addLine(to: CGPoint(x: rect.maxX - tr, y: rect.minY))
    p.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.minY), tangent2End: CGPoint(x: rect.maxX, y: rect.minY + tr), radius: tr)
    p.addLine(to: CGPoint(x: rect.maxX, y: rect.maxY - br))
    p.addArc(tangent1End: CGPoint(x: rect.maxX, y: rect.maxY), tangent2End: CGPoint(x: rect.maxX - br, y: rect.maxY), radius: br)
    p.addLine(to: CGPoint(x: rect.minX + bl, y: rect.maxY))
    p.addArc(tangent1End: CGPoint(x: rect.minX, y: rect.maxY), tangent2End: CGPoint(x: rect.minX, y: rect.maxY - bl), radius: bl)
    p.addLine(to: CGPoint(x: rect.minX, y: rect.minY + tl))
    p.addArc(tangent1End: CGPoint(x: rect.minX, y: rect.minY), tangent2End: CGPoint(x: rect.minX + tl, y: rect.minY), radius: tl)
    p.closeSubpath()
    return p
  }

  /// The body's outline in a box of side `s` at the origin.
  static func bodyPath(_ w: Double, _ h: Double) -> Path {
    roundedRect(CGRect(x: 0, y: 0, width: w, height: h), (w * radius, w * radius, w * radius, w * cut))
  }

  /// The two eyes for a style and a pose, in body fractions (`eyeShapes`).
  static func eyes(_ style: String, _ pose: Pose) -> [EyeShape] {
    var base: Eye
    var right: Eye? = nil
    if pose.writing {
      base = writingEye
    } else if let e = pose.expression, let found = expressions[e] {
      base = found.0
      right = found.1
    } else {
      base = styles[style] ?? styles["round"]!
    }
    let dx = pose.look.0 + 0.025 * pose.turn.0
    let dy = pose.look.1 + 0.02 * pose.turn.1
    return eyeX.enumerated().map { side, cx in
      let e = side == 1 ? (right ?? base) : base
      let blink = pose.blink && (e.kind == .pill || e.kind == .ring || e.kind == .slant)
      let tx = pose.turn.0
      let far = (side == 1 && tx > 0) || (side == 0 && tx < 0) ? abs(tx) : 0
      let w = e.w * (1 - 0.12 * far)
      let h = blink ? max(0.03, e.h * 0.12) : e.h
      let center = 0.5 + (cx - 0.5) + dx
      return EyeShape(x: center - w / 2, y: e.cy - h / 2 + dy, w: w, h: h, kind: blink ? .pill : e.kind, side: side)
    }
  }

  private static func hash(_ a: Double, _ b: Double) -> Double {
    let s = sin(a * 127.1 + b * 311.7) * 43758.5453
    return s - floor(s)
  }

  private static func ease(_ k: Double) -> Double { k < 0.5 ? 2 * k * k : 1 - pow(-2 * k + 2, 2) / 2 }

  private static func noise(_ x: Double, _ y: Double) -> Double {
    let s = sin(x * 12.9898 + y * 78.233) * 43758.5453
    return s - floor(s)
  }

  /// An agent's idle life at `t` seconds (`idlePose`).
  static func idle(_ t: Double, seed: Double, active: Bool = false, expressions list: [FaceExpression] = [], every: Double = 6.5) -> Pose {
    let period = active ? 1.2 : 2.6
    let at = t / period + seed * 3.1
    let i = floor(at)
    func target(_ j: Double) -> (Double, Double) {
      ((hash(j, seed) * 2 - 1) * 0.85, (hash(j + 0.5, seed + 1) * 2 - 1) * 0.5)
    }
    let a = target(i)
    let b = target(i + 1)
    let k = ease(min(1, (at - i) * 2.4))
    var pose = Pose()
    pose.turn = (a.0 + (b.0 - a.0) * k, a.1 + (b.1 - a.1) * k)
    pose.blink = (t + seed * 1.7).truncatingRemainder(dividingBy: 3.9) < 0.12
    pose.squash = sin(t * (active ? 4 : 2.1) + seed) * (active ? 0.7 : 0.35)
    if !list.isEmpty {
      let slot = floor((t + seed * 5) / every)
      let phase = (t + seed * 5).truncatingRemainder(dividingBy: every)
      if phase > every - 1.7 { pose.expression = list[Int(hash(slot, seed + 2) * Double(list.count)) % list.count] }
    }
    return pose
  }

  /// The pose for a mode at `t` (the phone's `poseFor`).
  static func pose(_ mode: FaceMode, _ t: Double, seed: Double) -> Pose {
    switch mode {
    case .run:
      var p = idle(t, seed: seed, active: true)
      p.writing = true
      return p
    case .think:
      var p = idle(t, seed: seed, every: 99)
      let g = sin(t * 0.6 + seed)
      p.turn = (g * 0.45, -0.3)
      p.look = (g * 0.12, -0.14)
      return p
    case .rest:
      var p = Pose()
      p.expression = .closed
      p.turn = (0, 0.15)
      p.squash = sin(t * 1.1 + seed) * 0.3
      return p
    case .glad:
      var p = idle(t, seed: seed)
      p.expression = .happy
      p.turn = (p.turn.0 * 0.3, -0.1)
      return p
    case .idle:
      return idle(t, seed: seed, expressions: [.happy, .wink], every: 12)
    }
  }

  /// A stable seed per agent (the phone's `seedOf`).
  static func seed(_ key: String) -> Double {
    var s = 0
    for (i, c) in key.unicodeScalars.enumerated() { s = (s + Int(c.value) * (i + 1)) % 997 }
    return Double(s % 7) + Double(s % 100) / 100
  }

  /// Draws a whole agent at (x, y), side `s` (`drawAgent`), with its accessory. `progress` < 1: the body forming from
  /// the sky's pixels. `t` and `active` (at work) blink an antenna's light.
  static func draw(
    _ ctx: GraphicsContext, x: Double, y: Double, s: Double, look: AgentLook, pose: Pose, cells: Int? = nil,
    progress: Double = 1, t: Double = 2, active: Bool = false
  ) {
    let n = cells ?? self.cells(s)
    let tones = Palette.tones(look.color)
    let sx = 1 + 0.035 * pose.squash
    let sy = 1 - 0.045 * pose.squash
    let p = s / Double(n)
    let ax = pose.turn.0 * 0.62
    let ay = pose.turn.1 * 0.42
    let depth = s * 0.3
    let fw = s * cos(ax)
    let fh = s * cos(ay)
    let backX = -sin(ax) * depth
    let backY = -sin(ay) * depth
    let fx = (s - fw) / 2 - backX / 2
    let fy = (s - fh) / 2 - backY / 2

    var c = ctx
    c.translateBy(x: x + s / 2, y: y + s)
    c.scaleBy(x: sx, y: sy)
    c.translateBy(x: -s / 2, y: -s)

    if progress >= 1, abs(backX) > 0.5 || abs(backY) > 0.5 {
      let slices = max(2, Int((hypot(backX, backY) / (s / 24)).rounded()))
      for k in stride(from: slices, through: 1, by: -1) {
        let f = Double(k) / Double(slices)
        let fill = k == 1 ? tones[1] : (k % 2 == 1 && slices > 3) ? tones[0] : tones[0].mix(tones[1], 0.35)
        let rect = CGRect(x: fx + backX * f, y: fy + backY * f, width: fw, height: fh)
        c.fill(roundedRect(rect, (fw * radius, fw * radius, fw * radius, fw * cut)), with: .color(fill.color))
      }
    }

    var face = c
    face.translateBy(x: fx, y: fy)
    face.scaleBy(x: fw / s, y: fh / s)
    var body = face
    if progress >= 1 { body.clip(to: bodyPath(s, s)) }
    var runs = Array(repeating: Path(), count: 6)
    for cy in 0..<n {
      for cx in 0..<n {
        let u = (Double(cx) + 0.5) / Double(n)
        let v = (Double(cy) + 0.5) / Double(n)
        var idx = tone(cx, cy, n, pose.turn)
        if progress < 1 {
          if !inBody(u, v) { continue }
          let order = 0.55 * noise(Double(cx), Double(cy)) + 0.45 * ((1 - v) * 0.6 + u * 0.4)
          let show = progress * 1.15 - order
          if show <= 0 { continue }
          if show < 0.08 { idx = 5 }
        }
        let x0 = (Double(cx) * p).rounded()
        let y0 = (Double(cy) * p).rounded()
        let w = (Double(cx + 1) * p).rounded() - x0 + 0.5
        let h = (Double(cy + 1) * p).rounded() - y0 + 0.5
        runs[idx].addRect(CGRect(x: x0, y: y0, width: w, height: h))
      }
    }
    for i in 0..<5 { body.fill(runs[i], with: .color(tones[i].color)) }
    body.fill(runs[5], with: .color(Palette.star.color))
    if progress > 0.92 {
      drawEyes(face, s: s, shapes: eyes(look.eyes, pose))
      if let piece = look.worn { drawAccessory(face, s: s, piece: piece, pose: pose, t: t, active: active) }
    }
  }

  /// Draws an agent in a face's box of `side` at the origin, as the phone lays it out (`agentLayout`, `framedLayout`):
  /// on its own at the bottom, or `framed` in its tile's sky with its feet near the edge; smaller with an accessory, so
  /// the accessory has room above it.
  static func drawFace(
    _ ctx: GraphicsContext, side: Double, look: AgentLook, pose: Pose, framed: Bool, progress: Double = 1,
    t: Double = 2, active: Bool = false
  ) {
    let worn = look.worn != nil
    if framed {
      drawTile(ctx, side: side, look: look)
      // Inside the tile's corners, as the phone's tile clips (a tall hat stops at its edge).
      var tile = ctx
      let corners = CGRect(x: 0, y: 0, width: side, height: side)
      tile.clip(to: Path(roundedRect: corners, cornerRadius: side * 0.3, style: .continuous))
      let inner = side * (worn ? 0.6 : 0.66)
      draw(
        tile, x: (side - inner) / 2, y: side - inner - side * (worn ? 0.1 : 0.14), s: inner, look: look, pose: pose,
        cells: side <= 32 ? 12 : nil, progress: progress, t: t, active: active)
    } else {
      let inner = side * (worn ? 0.74 : 0.86)
      draw(
        ctx, x: (side - inner) / 2, y: side - inner, s: inner, look: look, pose: pose,
        cells: side <= 18 ? 9 : side <= 32 ? 12 : nil, progress: progress, t: t, active: active)
    }
  }

  /// Samples of an ellipse's arc from `a0` to `a1` (radians, y down).
  private static func arc(_ cx: Double, _ cy: Double, _ rx: Double, _ ry: Double, _ a0: Double, _ a1: Double) -> Path {
    var p = Path()
    let steps = 18
    for i in 0...steps {
      let a = a0 + (a1 - a0) * Double(i) / Double(steps)
      let pt = CGPoint(x: cx + rx * cos(a), y: cy + ry * sin(a))
      if i == 0 { p.move(to: pt) } else { p.addLine(to: pt) }
    }
    return p
  }

  /// The eyes for a body of side `s` at the origin (`drawEyes`).
  static func drawEyes(_ ctx: GraphicsContext, s: Double, shapes: [EyeShape], color: Color = .white) {
    let lw = max(1.4, s * 0.055)
    let stroke = StrokeStyle(lineWidth: lw, lineCap: .round, lineJoin: .round)
    for e in shapes {
      let ex = e.x * s
      let ey = e.y * s
      let w = e.w * s
      let h = e.h * s
      let cx = ex + w / 2
      let cy = ey + h / 2
      switch e.kind {
      case .arc:
        ctx.stroke(arc(cx, ey + h, max(0.5, w / 2 - lw / 2), h, .pi, 2 * .pi), with: .color(color), style: stroke)
      case .cup:
        ctx.stroke(arc(cx, ey, max(0.5, w / 2 - lw / 2), h, 0, .pi), with: .color(color), style: stroke)
      case .lid:
        var p = arc(cx, ey, w / 2, h, 0, .pi)
        p.closeSubpath()
        ctx.fill(p, with: .color(color))
      case .spiral:
        var p = Path()
        let r = min(w, h) / 2 - lw / 2
        for i in 0...48 {
          let a = Double(i) / 48 * 1.6 * 2 * .pi
          let rr = r * (0.18 + 0.82 * Double(i) / 48)
          let pt = CGPoint(x: cx + cos(a) * rr, y: cy + sin(a) * rr)
          if i == 0 { p.move(to: pt) } else { p.addLine(to: pt) }
        }
        ctx.stroke(p, with: .color(color), style: StrokeStyle(lineWidth: lw * 0.75, lineCap: .round, lineJoin: .round))
      case .heart:
        var p = Path()
        let t = ey + h * 0.3
        p.move(to: CGPoint(x: cx, y: ey + h))
        p.addCurve(
          to: CGPoint(x: cx, y: t), control1: CGPoint(x: ex - w * 0.1, y: ey + h * 0.55),
          control2: CGPoint(x: ex, y: ey - h * 0.1))
        p.addCurve(
          to: CGPoint(x: cx, y: ey + h), control1: CGPoint(x: ex + w, y: ey - h * 0.1),
          control2: CGPoint(x: ex + w * 1.1, y: ey + h * 0.55))
        ctx.fill(p, with: .color(color))
      case .star:
        var p = Path()
        let r = min(w, h) / 2
        for i in 0..<8 {
          let a = Double(i) / 8 * 2 * .pi - .pi / 2
          let rr = i % 2 == 1 ? r * 0.32 : r
          let pt = CGPoint(x: cx + cos(a) * rr, y: cy + sin(a) * rr)
          if i == 0 { p.move(to: pt) } else { p.addLine(to: pt) }
        }
        p.closeSubpath()
        ctx.fill(p, with: .color(color))
      case .cross:
        var p = Path()
        p.move(to: CGPoint(x: ex + lw / 2, y: ey + lw / 2))
        p.addLine(to: CGPoint(x: ex + w - lw / 2, y: ey + h - lw / 2))
        p.move(to: CGPoint(x: ex + w - lw / 2, y: ey + lw / 2))
        p.addLine(to: CGPoint(x: ex + lw / 2, y: ey + h - lw / 2))
        ctx.stroke(p, with: .color(color), style: stroke)
      case .ring:
        let rx: Double = max(0.5, w / 2 - lw / 2)
        let ry: Double = max(0.5, h / 2 - lw / 2)
        let box = CGRect(x: cx - rx, y: cy - ry, width: 2 * rx, height: 2 * ry)
        ctx.stroke(Path(ellipseIn: box), with: .color(color), style: stroke)
      case .slant:
        let inner = e.side == 0 ? ex + w : ex
        let outer = e.side == 0 ? ex : ex + w
        var p = Path()
        p.move(to: CGPoint(x: outer, y: ey))
        p.addLine(to: CGPoint(x: inner, y: ey + h * 0.38))
        p.addLine(to: CGPoint(x: inner, y: ey + h - w / 2))
        p.addQuadCurve(to: CGPoint(x: cx, y: ey + h), control: CGPoint(x: inner, y: ey + h))
        p.addQuadCurve(to: CGPoint(x: outer, y: ey + h - w / 2), control: CGPoint(x: outer, y: ey + h))
        p.closeSubpath()
        ctx.fill(p, with: .color(color))
      case .pill:
        let r = min(w, h) / 2
        ctx.fill(Path(roundedRect: CGRect(x: ex, y: ey, width: w, height: h), cornerRadius: r), with: .color(color))
      }
    }
  }

  /// The tile's sky: an n×n Bayer dither from the top tone to the bottom one (`avatarSky`), clipped to the tile.
  static func drawTile(_ ctx: GraphicsContext, side: Double, look: AgentLook) {
    let (top, bottom) = Palette.tileSky(look.color)
    let n = max(8, Int((side * 2 / 4).rounded()))
    let cell = side / Double(n)
    var tile = ctx
    tile.clip(to: Path(roundedRect: CGRect(x: 0, y: 0, width: side, height: side), cornerRadius: side * 0.3, style: .continuous))
    var deep = Path()
    tile.fill(Path(CGRect(x: 0, y: 0, width: side, height: side)), with: .color(top.color))
    for y in 0..<n {
      let t = min(1, max(0, (Double(y) / Double(n - 1)) * 1.15 - 0.1))
      for x in 0..<n where t > Dither.at(x, y) {
        deep.addRect(CGRect(x: Double(x) * cell, y: Double(y) * cell, width: cell + 0.5, height: cell + 0.5))
      }
    }
    tile.fill(deep, with: .color(bottom.color))
  }
}

/// An agent's face, alive: drawn every frame while it moves, still with Reduce Motion, in Always On, or when `live` is
/// off. `framed`: standing in its own pixel sky on a rounded tile (the apps' framed avatar). `forming`: the moment it
/// first shows, its body arrives from the sky's pixels.
struct AgentFaceView: View {
  var look: AgentLook
  var size: CGFloat
  var mode: FaceMode = .idle
  var framed = false
  var live = true
  var seed: Double = 0
  var formingSince: Date? = nil
  /// Turned this far to a side (-1...1, right positive) instead of looking around: the faces beside the first page's
  /// middle one, looking at it.
  var lean: Double? = nil

  @Environment(\.isLuminanceReduced) private var dimmed
  @Environment(\.accessibilityReduceMotion) private var reduced

  private static let formingSeconds = 0.9

  var body: some View {
    let moving = live && !dimmed && !reduced
    TimelineView(.animation(minimumInterval: 1.0 / 30, paused: !moving)) { timeline in
      Canvas { ctx, canvasSize in
        let t = moving ? timeline.date.timeIntervalSinceReferenceDate : 2
        let side = Double(min(canvasSize.width, canvasSize.height))
        var pose = AgentEngine.pose(mode, t, seed: seed)
        if let lean {
          pose.turn = (lean, pose.turn.1 * 0.5)
          pose.look = (lean * 0.16, 0)
        }
        var progress = 1.0
        if let since = formingSince, moving {
          progress = min(1, max(0, timeline.date.timeIntervalSince(since) / Self.formingSeconds))
        }
        AgentEngine.drawFace(
          ctx, side: side, look: look, pose: pose, framed: framed, progress: progress, t: t, active: mode == .run)
      }
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}

/// An agent's face, still (no timeline): for the complications, which draw once per entry.
struct AgentFaceStill: View {
  var look: AgentLook
  var size: CGFloat
  var mode: FaceMode = .idle
  var framed = false
  var seed: Double = 0

  var body: some View {
    Canvas { ctx, canvasSize in
      let side = Double(min(canvasSize.width, canvasSize.height))
      let pose = AgentEngine.pose(mode, 2, seed: seed)
      AgentEngine.drawFace(ctx, side: side, look: look, pose: pose, framed: framed, active: mode == .run)
    }
    .frame(width: size, height: size)
    .accessibilityHidden(true)
  }
}
