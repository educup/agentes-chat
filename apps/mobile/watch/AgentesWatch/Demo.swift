#if DEBUG
  import Foundation

  /// Sample data for screenshots in a debug build (the CI's watch pictures): launched with `-demo <scene>`, the app
  /// shows invented agents, people, conversations and requests in two invented workspaces and never reaches a server.
  /// Scenes: now (default), swiped, person, workspace, waiting, chats, chat, working, team, request, holding, approved,
  /// agent, talk, record, thinking, pair, empty.
  enum Demo {
    static var scene: String? {
      let s = UserDefaults.standard.string(forKey: "demo")
      return s?.isEmpty == false ? s : nil
    }

    /// The page the first screen opens at.
    static var page: Int? {
      switch scene {
      case "waiting": return 1
      case "chats": return 2
      case "working": return 3
      case "team": return 4
      default: return nil
      }
    }

    /// The agent in the middle of the first page.
    static var focus: String? {
      switch scene {
      case "swiped": return iris
      case "person": return "\(org):\(ana)"
      case "workspace": return zoe
      default: return nil
      }
    }

    /// The screens pushed over the first one.
    static var path: [Route] {
      switch scene {
      case "request", "holding", "approved": return [.request("approval:\(otto)")]
      case "agent": return [.agent(iris)]
      case "talk", "record", "thinking": return [.talk(dev)]
      case "chat": return [.chat(org, anaDm)]
      default: return []
      }
    }

    private static let iris = "00000000-0000-4000-8000-000000000001"
    private static let dev = "00000000-0000-4000-8000-000000000002"
    private static let nina = "00000000-0000-4000-8000-000000000003"
    private static let otto = "00000000-0000-4000-8000-000000000004"
    private static let lia = "00000000-0000-4000-8000-000000000005"
    private static let bento = "00000000-0000-4000-8000-000000000006"
    private static let zoe = "00000000-0000-4000-8000-000000000007"
    private static let teo = "00000000-0000-4000-8000-000000000008"
    private static let org = "00000000-0000-4000-8000-0000000000aa"
    private static let lumen = "00000000-0000-4000-8000-0000000000bb"
    private static let ana = "demo-person-ana"
    private static let caio = "demo-person-caio"
    private static let bia = "demo-person-bia"
    private static let rui = "demo-person-rui"
    private static let duda = "demo-person-duda"
    private static let anaDm = "00000000-0000-4000-8000-0000000000c1"
    private static let marketing = "00000000-0000-4000-8000-0000000000c2"
    private static let devDm = "00000000-0000-4000-8000-0000000000c3"
    private static let lumenGeral = "00000000-0000-4000-8000-0000000000c4"

    /// What the sample agents wear (Teo nothing): every accessory the engine draws shows on some screen.
    private static let wears: [String: String] = [
      iris: "headphones", dev: "cap", nina: "bow", otto: "hat", lia: "antenna", bento: "beanie", zoe: "flower",
    ]

    private static var pt: Bool { (Locale.preferredLanguages.first ?? "en").hasPrefix("pt") }
    private static func say(_ en: String, _ ptBR: String) -> String { pt ? ptBR : en }

    @MainActor
    static func load(into store: WatchStore, scene: String) {
      let now = Date().timeIntervalSince1970 * 1000
      let min = 60_000.0
      func item(
        _ kind: String, _ id: String, _ name: String, _ color: String, _ eyes: String, _ line: String,
        _ ago: Double, where place: String, approval: WatchApproval? = nil, resumesAt: Double? = nil
      ) -> WatchItem {
        WatchItem(
          kind: kind, agentId: id, agentName: name, orgId: org, where: place, channelId: nil, threadId: nil,
          messageId: nil, since: now - ago * min, resumesAt: resumesAt, line: line,
          look: AgentLook(color: color, eyes: eyes, accessory: wears[id]), approval: approval)
      }
      func agent(
        _ id: String, _ name: String, _ role: String, _ color: String, _ eyes: String, working: Bool, line: String?,
        in place: String = org
      ) -> WatchAgent {
        WatchAgent(
          id: id, orgId: place, name: name, role: role, look: AgentLook(color: color, eyes: eyes, accessory: wears[id]),
          presence: working ? "working" : "online", working: working, line: line, activeAt: now)
      }
      func person(
        _ id: String, _ name: String, _ presence: String, in place: String = org, status: String? = nil,
        dm: String? = nil, unread: Int = 0, line: String? = nil, ago: Double? = nil
      ) -> WatchPerson {
        WatchPerson(
          id: id, orgId: place, name: name, photo: nil, presence: presence, status: status, dmId: dm, unread: unread,
          line: line, lastAt: ago.map { now - $0 * min })
      }
      let dm = say("Direct message", "Conversa")
      let items: [WatchItem] = [
        item(
          "approval", otto, "Otto", "amber", "wide", say("Pay the design studio's invoice", "Pagar a nota do estúdio"),
          2, where: "#financeiro",
          approval: WatchApproval(
            id: "a1", title: say("Pay invoice #4812: R$ 3.200", "Pagar a nota nº 4812: R$ 3.200"),
            why: say(
              "It's due today and matches the signed proposal.",
              "Vence hoje e bate com a proposta assinada."),
            expiresAt: now + 240 * min)),
        item(
          "question", nina, "Nina", "rose", "happy", say("Which headline goes on the launch post?", "Qual título vai no post do lançamento?"),
          6, where: "#marketing"),
        item("working", iris, "Iris", "violet", "round", say("Reading 14 sources on the market", "Lendo 14 fontes sobre o mercado"), 12, where: "#pesquisa"),
        item("working", dev, "Dev", "sky", "dots", say("Writing the fix for the login", "Escrevendo a correção do login"), 4, where: dm),
        item("working", lia, "Lia", "teal", "round", say("Answering 3 customers", "Respondendo 3 clientes"), 1, where: "#suporte"),
      ]
      let team: [WatchAgent] = [
        agent(iris, "Iris", say("Research", "Pesquisa"), "violet", "round", working: true, line: nil),
        agent(dev, "Dev", say("Engineering", "Engenharia"), "sky", "dots", working: true, line: nil),
        agent(lia, "Lia", say("Support", "Suporte"), "teal", "round", working: true, line: nil),
        agent(nina, "Nina", "Marketing", "rose", "happy", working: false, line: nil),
        agent(otto, "Otto", say("Finance", "Financeiro"), "amber", "wide", working: false, line: nil),
        agent(bento, "Bento", "Ops", "green", "sleepy", working: false, line: nil),
        agent(zoe, "Zoe", say("Sales", "Vendas"), "teal", "happy", working: false, line: nil, in: lumen),
        agent(teo, "Teo", say("Content", "Conteúdo"), "indigo", "round", working: false, line: nil, in: lumen),
      ]
      let askReview = say("Can you review the launch post?", "Pode revisar o post do lançamento?")
      let people: [WatchPerson] = [
        person(ana, "Ana", "online", dm: anaDm, unread: 1, line: askReview, ago: 3),
        person(caio, "Caio", "busy", status: say("🎧 Focused until 3 pm", "🎧 Focado até 15h"), ago: 90),
        person(bia, "Bia", "away"),
        person(rui, "Rui", "offline"),
        person(duda, "Duda", "online", in: lumen),
      ]
      let chats: [WatchChat] = [
        WatchChat(
          id: anaDm, orgId: org, kind: "dm", name: "Ana", with: .init(type: "person", id: ana, look: nil, photo: nil),
          unread: 1, mentions: 1, muted: false,
          last: .init(author: "Ana", mine: false, text: askReview, media: nil, at: now - 3 * min)),
        WatchChat(
          id: marketing, orgId: org, kind: "channel", name: "#marketing", with: nil, unread: 3, mentions: 0,
          muted: false,
          last: .init(
            author: "Nina", mine: false,
            text: say("I put up 3 headline options for the post", "Subi 3 opções de título para o post"), media: nil,
            at: now - 8 * min)),
        WatchChat(
          id: devDm, orgId: org, kind: "dm", name: "Dev",
          with: .init(
            type: "agent", id: dev, look: AgentLook(color: "sky", eyes: "dots", accessory: wears[dev]), photo: nil),
          unread: 0,
          mentions: 0, muted: false,
          last: .init(
            author: "", mine: true, text: say("Is the login fix live yet?", "A correção do login já está no ar?"),
            media: nil, at: now - 26 * min)),
        WatchChat(
          id: lumenGeral, orgId: lumen, kind: "channel", name: "#geral", with: nil, unread: 0, mentions: 0,
          muted: false,
          last: .init(author: "Duda", mine: false, text: "", media: "gif", at: now - 70 * min)),
      ]
      let orgs = [
        WatchOrg(id: org, name: "Acme", logo: nil, accent: "#6e45d1"),
        WatchOrg(id: lumen, name: "Lumen", logo: nil, accent: "#1f8a4c"),
      ]
      switch scene {
      case "empty":
        store.snapshot = WatchSnapshot(v: 1, at: now, now: [], team: team.map { var a = $0; a.working = false; return a }, orgs: [])
      default:
        store.snapshot = WatchSnapshot(
          v: 1, at: now, now: items, team: team, orgs: orgs, people: people, chats: chats)
      }
      if scene == "thinking" {
        store.talks[dev] = Talk(
          agentId: dev, said: say("Is the login fix live yet?", "A correção do login já está no ar?"), reply: "",
          phase: .working("running"))
      }
      if scene == "talk" {
        store.talks[dev] = Talk(
          agentId: dev,
          said: say("Is the login fix live yet?", "A correção do login já está no ar?"),
          reply: say(
            "Not yet: the fix is written and the tests pass. **Deploying needs your approval**, I'll ask in #eng.",
            "Ainda não: a correção está pronta e os testes passaram. **O deploy precisa da sua aprovação**, vou pedir no #eng."),
          phase: .answered)
      }
    }

    /// A conversation's sample messages: the one with Ana, or none.
    static func thread(_ channelId: String) -> WatchChatThread {
      let now = Date().timeIntervalSince1970 * 1000
      let min = 60_000.0
      guard channelId == anaDm else {
        return WatchChatThread(id: channelId, orgId: org, kind: "dm", name: "", messages: [])
      }
      let her = WatchMessage.Author(type: "person", id: ana, name: "Ana", look: nil, photo: nil)
      let me = WatchMessage.Author(type: "person", id: "demo-me", name: "", look: nil, photo: nil)
      let nina = WatchMessage.Author(
        type: "agent", id: Demo.nina, name: "Nina",
        look: AgentLook(color: "rose", eyes: "happy", accessory: wears[Demo.nina]), photo: nil)
      func message(_ id: String, _ author: WatchMessage.Author, _ text: String, _ ago: Double, files: Int = 0)
        -> WatchMessage
      {
        WatchMessage(
          id: id, author: author, mine: author.id == me.id, text: text, media: nil, files: files, at: now - ago * min)
      }
      return WatchChatThread(
        id: anaDm, orgId: org, kind: "dm", name: "Ana",
        messages: [
          message(
            "m1", me, say("Nina wrote three headlines, I liked the second", "A Nina escreveu três títulos, gostei do segundo"),
            40),
          message("m2", her, say("Me too! It's **short** and clear", "Também! É **curto** e claro"), 34),
          message(
            "m3", nina, say("I put the three in the doc with the numbers", "Coloquei os três no documento com os números"), 30,
            files: 1),
          message("m4", her, say("Can you review the launch post?", "Pode revisar o post do lançamento?"), 3),
        ])
    }
  }
#endif
