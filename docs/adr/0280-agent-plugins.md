# 0280. Plugins: a program or a bot on one agent, installed from the connectors store

- Status: Proposed
- Date: 2026-12-08
- Code: `packages/engine/src/plugins/*` (`catalog.ts` recipes, `scripts.ts` the computer's scripts, `installs.ts` the
  driver, `context.ts` what the agent is taught), `packages/db/src/schema/plugins.ts` (`agent_plugins`, migration
  0411), `apps/server/src/routes/app/plugins.ts` (`/api/app/organizations/{orgId}/plugins*`,
  `/api/app/plugins/x-api/callback`, `…/plugins/x-api/return`), `apps/server/src/routes/plugin-tokens.ts` (`/api/plugins/token`,
  `plugins/tokens.ts`), the `plugins` sweep in `apps/server/src/workers.ts`, the plugin rules in
  `packages/adapters/src/command-policy.ts`; apps: `packages/client/src/plugins/*` and
  `packages/client/src/lib/plugins.ts` (the words and steps both apps share), `apps/web/src/components/plugins/*`
  (`PluginFlow`, `PluginsSection`, `plugin-store`), the store's entries in `apps/web/src/components/ConnectorCatalog.tsx`;
  the phone: `apps/mobile/src/features/connectors/` (`plugins.ts`, `PluginPage.tsx`, `PluginFlow.tsx`,
  `PluginRows.tsx`, `PluginReturn.tsx`, `KindTag.tsx`)

## Context

Some services an agent should work in have no MCP server a workspace can connect once for everyone: a person's own
WhatsApp, an X developer app paid from the person's own credits, a Telegram bot, a team's App Store Connect or Google
Play Console key. Each of them is one account, used by one agent, and most are reached through a command-line program
that signs in and keeps a session on a computer. People could install those programs on the agent's computer by
hand, but that means a terminal, the program's own sign-in steps and knowing where its keys may live.

The store already knows how to explain a service and connect it in one flow. What it lacked is a kind of entry that
goes on one agent, runs on that agent's computer, and asks only for what the person has to give.

## Decision

1. **A plugin is a recipe in data.** `PLUGIN_RECIPES` holds each plugin's category, mark, notice, program (name,
   version, source, license and one pinned build per platform with its sha256), its steps, the fields the person
   fills in (each with the Vault key name it is saved under and a shape check), the folders that hold its session,
   and what the agent is taught while it is ready. The steps are generic: `keys`, `file`, `token` (the person's input,
   before the server starts), `program`, `configure`, `scan`, `signIn`, `ask`, `check`. No plugin has code of its own
   outside its recipe and its few scripts; the apps draw every screen from the step and its `detail`.
2. **The first five.** WhatsApp (`wacli`, a linked device of the person's phone: `program`, `scan`, `check`), X API
   (`xurl` with the team's own X app: `keys`, `program`, `configure`, `signIn`, `check`), Telegram (a bot of the
   person's own, no program: `token`, `check`), App Store Connect (`asc` with an API key: `keys`, `program`,
   `configure`, `check`), Google Play Console (`gplay` with a service account: `file`, `program`, `configure`, `ask`,
   `check`).
3. **One agent, one account.** An install is an `agent_plugins` row: one per agent and plugin, with its computer,
   status (`installing`, `waiting` for a person, `ready`, `broken`, `failed`), step, what the step shows (`detail`,
   nothing secret, whitelisted when sent), the account as people know it, the Vault items it saved and its version.
   Installing and removing take managing the agent and "Conectar apps" (`manage_connectors`); a right hand is
   someone's own and takes none. On a computer where agents share one user, one agent per plugin.
4. **The person's keys go to the Vault.** Each field is saved as a Vault key shared with that agent alone (the team's
   when the installer manages credentials, else the installer's own), named `<KEY>_<HANDLE>`. A key file is text and
   is saved as it is. At `configure`, the server opens them and seals each to the computer's one-use key (ADR 0144),
   so they cross the computer's socket only sealed; there the program writes them where it reads them,
   inside its secret folder. A recipe with `serverToken` keeps its key off the computer and out of every agent's
   reach (its Vault keys are shared with no agent): App Store Connect's `.p8` key stays on the server, the
   computer gets a credential of the install's own (`agp_<install>_<secret>`, sealed the same way; only its SHA-256
   is kept, `agent_plugins.token_hash`), and `asc` runs through a launcher that sets `ASC_BEARER_TOKEN_COMMAND` to a
   script asking `POST /api/plugins/token` with it (`plugins/tokens.ts`). Each answer is an ES256 token that lasts
   19 minutes (Apple's limit is 20), refused while the agent is held or archived or the workspace is paused; removing
   the install takes the credential back. Notarization, which needs the key itself, isn't offered.
5. **The server drives the computer.** Every server step is one `exec` with a fixed POSIX script, run as the agent and
   pre-approved, whose `AGENTES_PLUGIN <word>` lines say what happened. The program is downloaded with curl or wget,
   checked against the recipe's sha256 and placed in `~/.local/share/agentes-plugins/bin/`, never over a copy the
   person installed themselves. Sign-ins that wait for a person run in the background on the computer; the server
   reads them with long-polls (up to 20 s per call), so the computer's Activity shows a handful of steps, not a poll a
   second. One replica drives an install at a time (a 6-minute lease); the flow's poll or the `plugins` sweep picks up
   one that nobody drives.
6. **The person's part.** `scan`: the code the program prints becomes a QR to scan, or, by the phone's number, a code
   to type on the phone; it runs out after 5 minutes and a new one is a click. `signIn`: the program's sign-in page
   comes back to `/api/app/plugins/x-api/callback`, which finds the install by the page's `state`, only for who
   started it, hands the address to the program and sends the browser back to the store. A sign-in the phone app
   opened (its install or restart carried the app's header, kept as `detail.app`) goes on from the callback to the
   app's link, `agenteschat://connectors/plugin-return`, with X's query: the system's sign-in browser has no session
   of ours, so the app sends that query to `POST …/plugins/x-api/return` with its own, and the same rule applies (only
   who started it, only while it waits), as a connector's sign-in comes back to the app (ADR 0035). `ask`: Google Play reaches
   no app until the service account is invited in Play Console; the flow shows the address to invite and checks every
   20 s for 15 minutes, the sweep every 10 minutes after that, and says when the reporting API must be turned on.
7. **Telegram is the native connector.** Its token makes a Telegram connection (ADR 0170) granted to that agent alone,
   with a routine on the bot's messages that answers through the bot; one bot per workspace.
8. **What the agent may do.** The plugin's folders are secret to every read (the account folders' rule), `*.p8` is a
   secret key file, and xurl's token commands are refused. Every write that reaches outside (sending a WhatsApp
   message, posting on X, anything that changes App Store Connect or Google Play, Telegram replies) is a sensitive
   command: it asks a person and is refused in missions. While ready on the agent's current computer, the recipe's
   text joins the agent's context with the program's path.
9. **Kept and removed.** The sweep checks every ready or broken install every 6 hours (WhatsApp also syncs, so its
   linked device stays alive); a signed-out account turns `broken` with the reason. Removing signs out, deletes the
   program (when this install put it there) and the plugin's folder, removes its Vault items and, for Telegram, its
   connection and routine. Deleting the agent (ADR 0082) removes each of its plugins the same way, before its
   tombstone.
10. **In the store.** Plugins sit in the store's categories (Messaging and App stores are new) and every entry says
    what it is beside its name, in words with an icon: "Plugin" or "MCP". A plugin's page opens with what to know
    first when the recipe has a notice (not the service's own app; the person's account pays for the use), says what
    the person will need, and installs on the agent its footer picks.
    The flow shows the agent at work with the service's mark and the steps as bars until the person's part comes.
    Settings › Connectors lists the workspace's plugins with their account, state and agent.
11. **On the phone.** Conectores has the same store for who manages connectors, on the team's side: plugins on the
    shelves of their categories and among the featured (X API first while no agent has it), each row with its kind
    beside its name; a plugin's page over its brand's art (the agent picked on the agents' own screen, then "Install on
    <agent>"); the install in a sheet with the same steps, where WhatsApp asks for the number first (the phone that would
    scan a code is this one, so it gets a code to type in WhatsApp) and a key file is read as text on the phone; the
    installed ones a group of Conectores, each opening its install where it is, or its own screen with Remove.

## Consequences

- A new plugin is a recipe, its scripts' few lines and its words; the flow, the Vault, the computer and the checks
  come with it.
- A pinned build means a program's update is a recipe change, reviewed like code.
- The programs are other people's: WhatsApp's is not WhatsApp's own app, and the store says so before installing.

## Not in this version

- WhatsApp messages starting an agent's run (they are read when the agent looks).
- Windows computers.
- A routine offered when an install is done, other than Telegram's.
