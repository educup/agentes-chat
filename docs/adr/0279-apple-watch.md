# 0279. The Apple Watch app: the agents at work and what waits on you, on the wrist

- Status: Proposed
- Date: 2026-12-07
- Code: `apps/mobile/watch/` (the SwiftUI app `AgentesWatch`, its complications `AgentesWidgets`, both built from
  `Shared`), `apps/mobile/plugins/with-watch-app.js` (the two targets in the iPhone project at `expo prebuild`),
  `apps/mobile/modules/watch-link/` (`WatchLink`, the iPhone's side of WatchConnectivity),
  `apps/mobile/src/features/watch/link.ts` (`useWatchLink`, `clearWatchLink`), `packages/engine/src/watch.ts`
  (`watchSnapshotOf`, `watchStatusLine`), `apps/server/src/routes/app/watch.ts` (`GET /api/app/watch`),
  `.github/workflows/ios.yml` (`watch`: its pictures on the watchOS Simulator)

## Context

People leave agents working and walk away. What they need from the wrist is short: is anyone still working, is
anything waiting on me, and can I let it through without taking the phone out. A request that waits on a person is
the one thing that stops an agent (ADR 0273); deciding it from the wrist is the shortest way to unblock it. Talking
to an agent by voice is the other thing a watch does better than a phone in a pocket.

The phone already has both halves: the Live Activity's state (`liveActivityStateOf`, what each agent is doing and what
waits on the person) and the approval routes. The watch should read those, not a model of its own.

## Decision

1. **A native watchOS app inside the iPhone app.** SwiftUI, watchOS 10 or later, one target (`<bundle id>.watchkitapp`)
   with its complications in a WidgetKit extension (`….watchkitapp.widgets`). Its sources live in `apps/mobile/watch`
   and are never generated; a config plugin adds the two targets to the native project `expo prebuild` makes, writes
   their Info.plist and entitlements from the app's version, build number and bundle id, and embeds the watch app in
   the iPhone app. Signing is the iPhone app's: automatic, the CI registering the two new identifiers.
2. **One read for everything it shows.** `GET /api/app/watch` answers `{ v, at, now, team, orgs }` for the signed-in
   person across their workspaces: `now`, the Live Activity's items (working, paused, and requests: approval,
   question, secret) worded in the person's language (`Accept-Language`), an approval carrying its id, title, why
   and expiry so it is decided from the wrist; `team`, the agents the person may talk to (`canTalkTo`), those at work
   first, at most 24 per workspace. No new state on the server: the watch reads what the phone's Live Activity reads.
3. **The session comes from the iPhone.** The phone hands its server address, session cookie and language to the
   watch over WatchConnectivity (`WatchLink.share`, as the application context, sent again whenever it changes and on
   sign-out as `signedOut`); the watch keeps it in a keychain group shared with its complications and asks for it
   again while the phone is reachable when it has none or the server refuses it. The watch then talks to the server
   on its own, as the phone app does (ADR 0035: no `Origin`, `X-Agentes-Client: mobile`, the cookie), never through
   the phone, so it works on Wi‑Fi or cellular with the phone away. No provider key or other secret goes to the watch.
4. **What it shows.** Vertical pages (the Digital Crown): the night sky with the agents at work standing on its
   horizon in their auras, how many work (Doto, the brand's count face) and the first request waiting; then the
   requests, the work under way (a live timer each), and who you can talk to. The faces are the apps' one engine
   (`packages/ui/src/agent/engine.js`) ported to SwiftUI Canvas with the same numbers: body tones, dither, eyes,
   poses, the forming from the sky's pixels, the work aura (`WORK_AURA`). Always On and Reduce Motion stop every
   animation and dim the sky. Cards are neutral; the warm tone is only for what waits on the person.
5. **Approve by holding.** An approval opens with its title and why; holding "Hold to approve" fills a line in the
   agent's light (a tap at the start and one when it lands; letting go early empties it), then the agent's face
   turns glad and pixels burst. "Refuse" is one tap. Both go to the approval routes (`…/approve`, `…/refuse`), so the
   rules are the server's: who may decide, expiry, the run resuming. Questions and secrets say to answer on the
   iPhone: they need typing or pasting.
6. **Talk by voice.** Talking to an agent opens the system's text input (dictation first; on watchOS 11 the double
   tap opens it) and posts to the person's conversation with that agent (`POST …/dms`, then the message), the same
   one the phone and the web show. The watch follows the run through the message's receipts and shows the agent's
   answer when it lands, for at most three minutes.
7. **Complications.** Circular, rectangular, inline and corner: the leading face (the first request's agent, else
   the first at work), how many wait on you (warm) and how many work, the first request's words. Each timeline entry
   reads the server with the shared session, falls back to the app's last snapshot, and asks again after 15 minutes;
   the app refreshes them when its snapshot changes and in a background refresh every 15 minutes. A request waiting
   raises the Smart Stack relevance.
8. **English and Brazilian Portuguese**, in String Catalogs (`Localizable.xcstrings`), the server wording the agents'
   lines in the person's language.
9. **Checked on the Simulator in CI.** `ios.yml` with `watch` builds the two watch targets for the watchOS Simulator
   and takes pictures of sample screens (`-demo <scene>`, debug builds only, invented agents, no server) in both
   languages on a large and a small watch. The archive installs the watchOS platform on a runner that lacks it.

## Consequences

- The iPhone app's archive now builds and embeds a watch app: a runner needs the watchOS platform (downloaded once
  when missing), and the Simulator build passes a destination, not `-sdk`, so each target builds for its own platform.
- A session cookie lives on the watch, in its keychain; signing out on the phone clears it there too. A watch that
  never hears from the phone again keeps reading until the server expires the session.
- Questions and secrets aren't answered on the wrist yet; neither are approvals that need more than yes or no
  ("approve always" stays on the phone and the web).
- The faces are a second port of the engine (after the phone's Skia one): a change to `engine.js` has to be carried to
  `apps/mobile/watch/Shared/AgentFace.swift` too.

## Amendment of 2026-12-08: people, conversations, workspaces, and a strip that lands in the middle

- **Workspaces.** The first page's strip goes workspace by workspace: the one where a request waits on the person
  first, then where someone wrote them, then where agents work, then the rest in the person's order. With several
  workspaces, the name under the face in the middle carries its workspace's mark (its logo, else its initial on its
  accent) and name, and crossing into another workspace taps a little stronger than the next face does. Rows of
  requests and works carry the mark too, conversations the mark and name, and "Talk to" has a section per workspace.
  `orgs` in `GET /api/app/watch` carries each workspace's `logo` and `accent`.
- **People.** `people` lists, per workspace (at most 24), everyone else with their photo (an app path, read with the
  session, or a sign-in provider's address, read without it), their presence as everyone sees it (a hidden person
  reads as offline; the presence adapter says who is connected), their written status, their DM with the person, its
  unread count and, while unread, their last message. On the strip, after the agents waiting and before the ones at
  work, come the people who wrote the person; after the agents, the ones here or who have a DM with them. A person is
  their photo or initial on a neutral tile with the pixel presence badge (ADR 0084); the sky behind them is neutral
  (agents are the ones with color); the balloon is their unread message, else their status, else where they are; a
  tap opens the DM, opening it on the server the first time.
- **Conversations.** `chats` lists the person's DMs and the channels they are in (at most 20), unread first, then the
  latest, with the last message as the lists word it. A page of its own, after the requests, shows them like
  notifications, unread as a count and a dot in the conversation's light (never a pill). A conversation opens with
  its latest 20 messages (`GET /api/app/watch/chats/{orgId}/{channelId}`, `watchChatOf`: only what the chat shows
  people, words in markdown cut at 1,200 characters, who wrote each), is marked read while open through the chat's
  route (`POST …/channels/{id}/read`, only when something new came), reads again every 4 seconds, and is answered
  with the system's text input through the chat's route. Files and threads stay on the phone: a message says how
  many files it carries.
- **The strip lands in the middle.** A swipe comes to rest a whole cell from the strip's start (`CellSnap`, a custom
  scroll target behavior), with the room at both ends inside the content, so the face that lands is exactly in the
  middle whatever the scroll view does with margins. The view-aligned behavior with content margins left faces off
  center on the device.
- The read now holds each workspace's members, channels and DMs too: heavier than before, still one read every few
  seconds while the app is in front.

## Amendment of 2026-12-08: accessories and voice messages

- **Accessories.** An agent's look in `GET /api/app/watch` carries its `accessory` ("none", or the one it wears), and
  the watch draws it as the apps do: the engine's pixel art on the body's 16×16 grid (`ACCESSORIES`,
  `ACCESSORY_PALETTE`, `ACCESSORY_CHECK`, `drawAccessory`), copied into `apps/mobile/watch/Shared/Accessories.swift`,
  with the head's lean as the body turns and breathes and the antenna's light blinking while the agent works. The body
  stands smaller with one, as on the phone (`agentLayout`, `framedLayout`), so it has room above. A test in
  `packages/ui` compares the Swift copy with the engine, so the two can't drift; an accessory a build doesn't know
  draws as none.
- **Voice messages.** The microphone records a voice message on the watch (AAC in an .m4a, the phone's format; its
  level read every 50 ms for the live wave, on the wave's grid of ADR 0100) and sends it through the phone's route
  (`POST …/channels/{id}/voice`, with its duration, wave and a `clientId`); the agent hears it as it hears the
  phone's. The system's text input opened the keyboard first on the larger watches, with dictation behind a small
  button, so it stays as writing, a second button beside the microphone, and alone where the workspace takes no voice
  messages (`GET …/voice/allowed`, or the route's 409). Recording opens at once with the time and the wave; Send stops
  and sends it, the bin or closing the screen throws it away, and leaving the app stops it and keeps it to send. A
  blip is tried again with the same `clientId`. Talking to an agent shows the take until its words are in (the
  message carrying its `clientId`; `WatchMessage.clientId` is the person's own message's), then follows the answer as
  for a written one; a take whose message doesn't come within 90 seconds and its own length (nothing was heard) says it didn't go. The
  watch asks for the microphone the first time (`NSMicrophoneUsageDescription`, worded in `InfoPlist.xcstrings`).
