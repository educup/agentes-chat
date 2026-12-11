import SwiftUI

// The agents' pixel accessories, from the one engine every app draws agents with (packages/ui/src/agent/engine.js:
// `ACCESSORY_PALETTE`, `ACCESSORY_CHECK`, `ACCESSORIES`, `drawAccessory`): the same rows of palette letters on the
// body's 16×16 grid, so a hat on the wrist is the hat on the phone. packages/ui/test/watch-accessories.test.ts
// compares this file with the engine.

enum AccessoryArt {
  /// One accessory: rows of palette letters, row 0 starting at (ox, oy) on the body's 16×16 grid, (0, 0) being the
  /// body's top left; it may reach past the body. "A" is the antenna's light.
  struct Piece {
    var ox: Int
    var oy: Int
    var rows: [String]
  }

  /// The antenna's light, and the tone it blinks to while the agent works.
  static let light = "#ff6b5e"
  static let lightBlink = "#ffd0c9"

  /// The accessory colors (`ACCESSORY_PALETTE`).
  static let palette: [Character: String] = [
    "K": "#1d1d1b",
    "k": "#3a3a37",
    "W": "#ffffff",
    "R": "#d0473c",
    "r": "#9e3029",
    "Y": "#f2c14e",
    "y": "#c99a2e",
    "P": "#ec6f9a",
    "p": "#b9466f",
    "B": "#3b82c4",
    "G": "#23272e",
    "g": "#7d8796",
    "N": "#e0604f",
    "n": "#a84436",
    "V": "#8f6ff0",
    "F": "#ffffff",
    "f": "#f7c9da",
    "O": "#f2c14e",
    "M": "#5b6270",
    "L": "#3fae6a",
    "H": "#3a3a37",
    "J": "#1d1d1b",
  ]

  /// The letters that change on a dark ground (`accessoryInk`), the watch's always: the headset's band and cup edge,
  /// near black there, would vanish.
  static let dark: [Character: String] = [
    "H": "#c9ced6",
    "J": "#c9ced6",
  ]

  /// A letter here is a 2-tone checker (dither) of two palette colors (`ACCESSORY_CHECK`).
  static let check: [Character: (Character, Character)] = [
    "c": ("K", "k"),
    "h": ("Y", "y"),
    "s": ("R", "r"),
    "m": ("N", "n"),
  ]

  /// Each accessory (`ACCESSORIES`).
  static let pieces: [String: Piece] = [
    "hat": Piece(
      ox: 2, oy: -6,
      rows: [
        "  KKKKKKKK  ",
        "  KkKKKKKK  ",
        "  KkKKKKKK  ",
        "  KKKKKKKK  ",
        "  RRRRRRRR  ",
        "KKKKKKKKKKKK",
        " KKKKKKKKKK ",
      ]),
    "cap": Piece(
      ox: 1, oy: -3,
      rows: [
        "    GGgGGG        ",
        "  GGGgGGGGGG      ",
        " GGGGGGGGGGGG     ",
        " GGGGGGGGGGGGKKKKK",
      ]),
    "headphones": Piece(
      ox: -1, oy: -3,
      rows: [
        "     KKKKKKKK     ",
        "   KK        KK   ",
        "  K            K  ",
        " K              K ",
        " K              K ",
        "K                K",
        "K                K",
        "K                K",
        "KKK            KKK",
        "KgK            KgK",
        "KgK            KgK",
        "KgK            KgK",
        "KKK            KKK",
      ]),
    "bow": Piece(
      ox: 10, oy: -3,
      rows: [
        "PP   PP",
        "PPP PPP",
        "PPPpPPP",
        "PPP PPP",
        "PP   PP",
      ]),
    "crown": Piece(
      ox: 3, oy: -5,
      rows: [
        "Y   YY   Y",
        "YY  YY  YY",
        "YhYYYYYYhY",
        "YYYRYYBYYY",
        "yyyyyyyyyy",
      ]),
    "antenna": Piece(
      ox: 6, oy: -6,
      rows: [
        " AA ",
        "AAAA",
        " AA ",
        " kk ",
        " kk ",
        " kk ",
        "KKKK",
      ]),
    "headset": Piece(
      ox: -1, oy: -3,
      rows: [
        "     HHHHHHHH     ",
        "   HH        HH   ",
        "  H            H  ",
        " H              H ",
        " H              H ",
        "H                H",
        "H                H",
        "H                H",
        "JKK              H",
        "JgK               ",
        "JgK               ",
        "JgK               ",
        "JKK               ",
        " k                ",
        " k                ",
        "  k               ",
        "   kkMM           ",
      ]),
    "beanie": Piece(
      ox: 1, oy: -5,
      rows: [
        "      WW      ",
        "     WWWW     ",
        "   NNNNNNNN   ",
        "  NNNNNNNNNN  ",
        " NNNNNNNNNNNN ",
        "mmmmmmmmmmmmmm",
        "mmmmmmmmmmmmmm",
      ]),
    "party": Piece(
      ox: 7, oy: -8,
      rows: [
        "   W   ",
        "  WWW  ",
        "   V   ",
        "  VVV  ",
        "  YYY  ",
        " VVVVV ",
        " YYYYY ",
        "VVVVVVV",
      ]),
    "flower": Piece(
      ox: 10, oy: -3,
      rows: [
        " FfF ",
        "FFOFF",
        "fOOOf",
        "FFOFF",
        " FfF ",
        "  L  ",
        " LL  ",
      ]),
    "scarf": Piece(
      ox: -1, oy: 12,
      rows: [
        " ssssssssssssssss ",
        "RRRRRRRRRRRRRRRRRR",
        "ssssssssssssssssRR",
        "             RRR  ",
        "             sss  ",
        "             RRR  ",
        "             R R  ",
      ]),
  ]
}

extension AgentLook {
  /// The accessory it wears, if this build draws it: none for "none", and none for one added since.
  var worn: AccessoryArt.Piece? {
    guard let accessory, accessory != "none" else { return nil }
    return AccessoryArt.pieces[accessory]
  }
}

extension AgentEngine {
  /// Where the accessories sit as the body turns and breathes, in body fractions (`bodyFrame(pose).head`).
  static func head(_ pose: Pose) -> (Double, Double) {
    (0.02 * pose.turn.0, 0.015 * pose.turn.1 - 0.03 * pose.squash)
  }

  /// Draws an accessory on a body of side `s`, in the body's own space (`drawAccessory`): the pose adds the head's
  /// lean; `t` and `active` blink the antenna's light while the agent works.
  static func drawAccessory(
    _ ctx: GraphicsContext, s: Double, piece: AccessoryArt.Piece, pose: Pose, t: Double, active: Bool
  ) {
    let u = s / 16
    let lean = head(pose)
    let hx = lean.0 * s
    let hy = lean.1 * s
    let blink = active && Int(floor(t * 3)) % 2 != 0
    // Cells in a row of one color go in one fill, in the engine's order (its cells overlap by 0.6 to close the seams).
    var tone = ""
    var run = Path()
    func flush() {
      if !tone.isEmpty { ctx.fill(run, with: .color(RGB(hex: tone).color)) }
      run = Path()
    }
    for (j, row) in piece.rows.enumerated() {
      for (i, letter) in row.enumerated() where letter != " " {
        let gx = piece.ox + i
        let gy = piece.oy + j
        var ch = letter
        if let pair = AccessoryArt.check[ch] { ch = (gx + gy) & 1 == 0 ? pair.0 : pair.1 }
        let next =
          ch == "A" ? (blink ? AccessoryArt.lightBlink : AccessoryArt.light) : (AccessoryArt.dark[ch] ?? AccessoryArt.palette[ch] ?? "#000000")
        if next != tone {
          flush()
          tone = next
        }
        run.addRect(CGRect(x: Double(gx) * u + hx, y: Double(gy) * u + hy, width: u + 0.6, height: u + 0.6))
      }
    }
    flush()
  }
}
