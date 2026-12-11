# 0215. Code sessions: a request in its own worktree, on the Code page

- Status: Proposed (being built)
- Date: 2026-11-20
- Extends: 0021 and 0077 (code tools on the agent's computer), 0025 (connected computers), 0032 (computer brains),
  0044 (a mission's worktree), 0058 and 0065 (the agent's desktop and terminal), 0042 (phones), 0145 (a task's
  conversation is a thread of its own), 0156 (the GitHub App)
- Code: db `packages/db/src/schema/code.ts` (`code_sessions`), migration `0321_code_sessions.sql` (`channel_kind`
  gains `code`); engine `packages/engine/src/code-sessions.ts` (`createCodeSession`, `prepareCodeSession`,
  `ensureCodeSessionsOn`, `codeAgentSql`, `worksInSessions`, `codeSessionContext`, `codeSessionBrief`, `admitCodeMembers`,
  `codeSessionDiff`, `codeSessionGit`, `codeSessionGitLog`, `codeSessionFiles`, `codeSessionFile`,
  `recordCodeSessionPr`, `codeStartOptions`), `messages.ts` (the session's agent
  answers like a DM; who is named joins), `jobs.ts` (never routed), `executor.ts` and `run-tools.ts` (the run's place),
  `brains/select.ts` (the place as a computer brain's computer and folder), `sandbox-tools.ts` (the code tools in the
  place), `tools/gateway.ts` (`CODE_SESSION_HIDDEN_TOOLS`), `sandbox.ts` (`codeRunning`), `context.ts` (the session's
  brief), `notification-producers.ts` (`codeSessionId`); server
  `apps/server/src/routes/app/code-sessions.ts`, `engine.ts` (the computer-online hook); client
  `packages/client/src/code/*`, `lib/work-context.ts` (`CodeConversation`); web `apps/web/src/components/code/*`,
  routes `org.$orgId.code.index.tsx` and
  `org.$orgId.code.$sessionId.tsx`, the sidebar tool `code`; §3 and §15–§19 (migration `0408_code_session_work`,
  protocol 107) name their own code at their end

## Context

People who program with agents work today in a tool of their own beside the chat: one terminal or window per task,
each in its own git worktree, the diff and the running app beside the conversation with the coding CLI. agentes.chat
already has every hard part of that: computers connected to the workspace with an OS user per agent (0025, 0057), the
agents thinking there with a coding CLI (0032) or with the workspace's models and their code tools (0021, 0077), a
mission's own worktree and branch (0044), the agent's
screen live with take-over (0058, 0065), phones the agents use (0042), PRs and approvals (0156). What is missing is a
place that puts them together around one request, and is as simple as typing into the CLI.

The page must work for any stack and any git flow: not only web projects, not only GitHub with pull requests and CI.

## Decision

### 1. A session is a request in its own worktree, with its own conversation

`code_sessions` holds the request's repository (`owner/name`), the agent, its computer, the branch
(`agentes/<handle>/<slug>-<4 hex>`: under the agent's own prefix, the only new branches the git proxy lets it push),
the base it started from (for a hosted repository, the remote's newest default branch, §3) and where that came from
(`base_from`), the worktree's folder (`.worktrees/c-<short id>` in the agent's folder) and its state (`preparing`,
`ready`, `failed`, `removed`).

Its conversation follows the task's model (0145): a channel of kind `code` (private, never listed) with one root
message (`meta.codeSession`), and the session is that thread's replies, so runs, steering, stop, approvals, live
events, receipts and the thread screen work unchanged. People are members of the channel: who opened it, and whoever
is named there with `@` (`admitCodeMembers`); agents named there join it too. Its faces stand in the header: whoever
opened it, or an admin, takes someone out, anyone else leaves (`removeChannelMember`, which lets a code session be
left and always keeps its own agent and whoever opened it). An agent called in reads, reviews and tests: its brief says
where the worktree is beside its own folder when they share the computer (`agentFolderOf`, the runner's folder name),
and to ask the session's agent otherwise.

A session may also start with no repository: a name with no owner (`hello-world`) is a project only on the agent's
computer, `projects/<name>` in its folder, made with `git init` on first use (or adopted with its files in a first
commit when the folder is there). Its session has the same worktree, diff and terminal; with no remote, the person
asks for a commit or a merge into the project's base branch in words, never a push or a pull request. A clone that
fails for want of GitHub access is said in the person's words with that way out (`errorCode: github_access`).

### 2. Its agent answers like in a DM, once its worktree is ready

What names nobody in the session goes to the session's agent (`codeAgentSql` in the `task_agent` step of
`insertMessageWithRuns`, `meta.forTask`), never to the router (`jobs.ts`). Before the worktree is ready nothing runs:
the request waits, and `prepareCodeSession` hands the newest person's message to the agent as one run once it is.

Who the agent answers holds here as anywhere (its audience and `talk_to_agents`, `canTalkTo`): only someone it answers
opens a session with it or is offered it (`createCodeSession`, `codeStartOptions`), a person called in whom it doesn't
answer reads the session and is told so when they write, and the message that waited for the worktree is the newest
of someone it answers (`releaseRequest`). Since the router never decides here, a message nobody answers (that person's,
one that waits for the worktree, one for a person) has its receipt settled when it is posted (`message.routed` with
nobody), so the apps never wait for a decision.

### 3. The worktree is the mission's, made for any request

`prepareCodeSession` clones or updates the repository's checkout through the git proxy (`git.sync`, `cloneOnMachine`)
and makes the worktree with the runner's `mission.worktree` op (0044: `.env` files copied, `info/exclude`), on the
agent's computer. Offline, paused or an older runner: it stays `preparing` and `ensureCodeSessionsOn` tries again when
the computer is back. The project's install is not run by the server: the agent's first turn is told the runner's
setup command (from the lockfile) and runs it like a person would.

**Where the branch starts** (amended 2026-12-06). A hosted session's new branch starts at the tip of the remote's
default branch (`origin/HEAD`), not at whatever branch the computer's checkout has out, so its diff and its pull request
carry only the session's commits (`WORKTREE_START_PROTOCOL`, protocol 107: `mission.worktree` `ensure` with
`startFrom: "remote"`, answered with `startedFrom`). The row keeps where it started (`base_from`, `baseFromOf`):
`remote` when the sync just before fetched it, `remote_cached` when the remote couldn't be reached and the tip is the
one the last fetch left, `checkout` when that tip couldn't be read or the worktree couldn't be added there (a partial
clone that can't fetch its files now), so the branch starts at the checkout's branch as before. The brief's first line
says which (`startedLine`): from `remote_cached` it asks the agent to fetch and look at `git log HEAD..origin/<base>`
before it pushes, from `checkout` to check `git log`, since the branch may hold commits that aren't the session's; the
Changes section says it too, only when the start isn't the remote's newest. An `ensure` asked again after its answer was
lost takes as the base where the branch leaves the nearer of the two lines, so the remote's newer commits never read as
the session's changes. A session that has its start already, a project only on the computer and a computer older than
107 aren't asked: `base_from` stays null and the branch starts as before.

A run in the session works in the worktree, whichever brain it thinks with: the session is the run's place
(`codeSessionContext`: the session's computer, from its row, and the worktree, relative to the agent's folder), read
once when the run starts (the executor, or the bridge for a computer brain's calls and its tasks' calls) and carried
on its tool context (`ToolContext.codeSession`). Every piece that runs something reads that place, never the brain's
kind:

- a computer brain's turn (`resolveBrain`) runs on that computer and opens in that folder, like a mission's: it never
  spills over to another computer, the pre-turn checkout sync of chat turns doesn't apply, and a warm start carries
  the session's flag (`brain.warm`'s `codeSession`, in the runner's process signature), so the turn finds a process
  with the session's tools. A worktree missing on the computer fails the turn and the session (its retry makes it
  again, `loseCodeWorktree`), never a fresh session in the agent's folder;
- our code tools (`run_code`, `start_task`, `read_file`, `write_file`, `list_files`, `import_file`) work in that
  folder when the call runs on the session's computer (`sessionFolder`, decided on the computer the call reached): a
  relative path is inside the worktree, never climbs out of it, comes back relative to it, and a path already given
  from the agent's folder is taken as it is; a script runs from there; `import_file`'s default goes under `.agentes/`,
  out of git; a task works on the session's branch (`branch` is refused there), and a Codex task keeps the agent's
  folder writable as its turns do;
- the Tool Gateway leaves what doesn't belong in a session out of every brain's tools, neither listed nor called
  (`CODE_SESSION_HIDDEN_TOOLS`: the Drive's file tools, the suggestion of a session, and `propose_mission`, since a
  session is already the place of its work, §6, §11).

The place holds only while the worktree is ready on the computer the agent uses now. Otherwise the session's own agent
has none, and reads why (`unavailable`: still being prepared, gone, or on a computer it left): its computer tools
refuse with those words and a computer brain's turn fails (`code_session_unavailable`), never working in the agent's
own folder or on a computer it no longer belongs to. An agent called in works in its own folder.
Who may have a session is one check (`worksInSessions`): a computer for the worktree, and a way to work in it there:
a computer brain brings its own shell, any other brain needs to be allowed to run code (`codeRunning`, the same rule
`run_code` and the desktop's tools apply: the grant, the workspace's code environment, the agent's computer). A
session takes any model.

The run also gets a brief naming the repository, branch, base and folder, and how to work there
(`codeSessionBrief`, the same for every brain; each tool's own description says how to use it): among it, that its screen is the session's preview, so what can be looked at it serves on
localhost and opens in its browser itself, looks at and fixes before saying it's done (the browser opens only http
and https), never asking the person to open it. Where the repository has no name for commits, the agent's goes in its
config once the worktree is made (`ensureGitIdentity`): the CLI commits with plain `git commit`.

**Where you left off** (addendum 2026-12-06). A computer brain's own session ends after an hour away, when it grows too
big or when its prompt changes, and its next run starts a fresh one with only the messages' text. When the session's own
agent starts such a fresh one in a session it already worked in (a run whose turn resumes nothing), it reads one turn
block, "# Where you left off in this session" (`codeSessionResume`): the pinned plan (§14: how much is done, what is
being done, what is next), the worktree's git read then through `exec` (what isn't committed, the commits not pushed or
not merged, and the step that leaves, a push or a pull request only when the person asks; cut at 5 s, `RESUME_GIT_MS`,
after which the size last counted stands in), the pull request (open, or merged as told where the session came from,
§8) and its own last six lines of work there (§7), oldest first. It is added after the brain plan settles, so it is
never part of the session's prompt key. Not on the session's first run, not for an agent called in, not for a model
brain (its history is whole) and not while the session has no place.

**Every path a tool takes** (addendum 2026-12-06). In a session, every tool that takes a path on a computer reads a
relative path in the session's folder when the call runs on the session's computer, by the code tools' rule
(`sessionFolder`, `inSessionFolder`, `shownPath` and `sessionPathOn` in `session-paths.ts`, decided on the computer the
call reached). That covers `review_media`'s file; `run_skill_script`, which runs from the worktree while the skill's own
files stay in the agent's folder; `request_secret`'s file; `phone_install`'s file and `phone_flow`'s `save_as`, when the
phone is on the session's computer; `browser_upload`'s and `browser_screenshot`'s path; and `desktop_do`'s `open` path
and `desktop_screenshot`'s. A path written in full is taken as it is, and a call on another computer keeps the agent's
folder there. While the session's own agent has no place, a relative path is refused with those words, as the code
tools refuse; it is never read in the agent's own folder instead.

- What a tool saves for the agent to open goes under the worktree's `.agentes/`, out of git through the repository's
  `info/exclude`, like `import_file`'s: a browser or desktop screenshot by default, and a skill's file
  `read_skill_file` copies (`.agentes/skills/<name>/`). Its answer names the file from the session's folder.
- A secret's file goes into the worktree only where git ignores it: `git check-ignore` runs there first, and the file
  is refused otherwise, or when git can't be asked, so a key never reaches a commit. `.agentes/` stays refused for it,
  as in the agent's folder.
- `git_clone`'s folder stays the agent's: a clone is a checkout of its own, beside the session's.

Code: engine `code-sessions.ts` (`baseFromOf`, `startedLine`, `codeSessionResume`), `executor.ts`, `session-paths.ts`
and the tools that take a path (`sandbox-tools.ts`, `device-tools.ts`, `browser/tools.ts`, `desktop/tools.ts`,
`skill-tools.ts`, `secret-request-tool.ts`); runner `mission-worktree.ts` (`remoteDefaultTip`); migration
`0408_code_session_work` (`base_from`).

### 4. The page: a list, a home in the agents' sky, and a session

- **List**: the sessions I take part in, grouped by repository, with their state in words (`preparing`, `working`,
  `waiting for you`, `ready`, the PR) and the change's size.
- **Home**: the field in the middle of the agents' fine sky (the agent page's cover sky). Over the field the page's
  title ("Coding mode", in the brand's face, as an added line of a diff: a block with a top and a side in the agent's
  own dithered material, which drops on "− Chat mode" as the home opens and knocks it off; a Beta tag beside it), and over it the agent
  picked in the field drawn in cubes from its own avatar (each pixel of the engine's drawing a cube, the avatar's tones
  through the sky's dither, plain WebGL: `agent-voxel.ts`, `CodeHomeAgent`). As the home opens the figure builds
  itself, each cube dropping into place from its foot up, while the title and the field rise into place
  under it; nothing waits for the build, and with reduced motion all of it is simply there. It turns a little toward
  the pointer, blinks with its face, and its cursor (the browser's, ADR 0040 §7.2) glides in as the last cube lands and
  waits beside it. The three stand in the middle of the sky; a window too short for them shows the title and the field
  alone, a browser without WebGL the flat avatar. Writing and Enter opens a session with the picked agent and
  repository (the last ones used come back); the computer is the agent's own, so there is nothing else to pick.
- **Session** (its panel amended 2026-12-06): the conversations under its header (its name, who is in it and its
  menu: its state is the list's and the line over the composer's, its branch the overview's), with the agent's model
  (the DM's picker, changed in place) and its plan's limits under the composer like a coding CLI's status line, and
  beside them the overview, a stack of sections with no tabs to pick from. The list's width and the conversation's
  drag, kept with the person's arrangement, and a session squeezed by the window folds the app's sidebar to its rail
  until the room comes back (`usePageRoom`, as beside a live file's conversation):
  - **The overview** (`CodePanel.tsx`, `CodeSection.tsx`, `layout.ts`): Changes, the session's computer, its agent's
    Commands, one section per phone in the session (§18), Files and Terminal. Each folds to its header, whose one line
    says what it holds (`summaries.ts`: "+12 −3 in 4 files", a screen's state and who uses it; a state word in its
    color, never a pill); moves (its header dragged, its ⋯ menu, Alt+↑ and Alt+↓ on its header, said to screen readers);
    and shares the height with the open one above it through the kit's resize handle (`ResizeHandle`). The overview's
    own ⋯ folds or opens them all and puts back the default arrangement, and its "+ Screen" adds a phone (§18). The
    arrangement is the person's in the workspace (`STORAGE_KEYS.codeLayout`: the order, the folds, the heights, and the
    list's and the conversation's widths), followed by the browser's other windows, and the same default for everyone
    until they change it: Changes, the computer and the Commands open, the rest folded, a phone open for whoever added
    it. What the page does by itself is never saved: the agent starting to use a screen opens its section and brings it
    into view, once per run, and on a phone-narrow window (600 px) every section starts folded. Where the window stacks
    the columns (960 px), each open section takes a set share and none drags. A screen streams only while its section is
    open and in view (`in-view.ts`: dropped after 1.5 s out of view or with the page hidden), and keeps its stream while
    the person controls it or has it in full screen. The browser keys of the old tabs are dropped without migration.
  - **Changes**: read with `git` in the worktree as its agent (the runner's `exec`, read-only commands), again every few
    seconds while it works (`codeSessionGitLog`); each read is cut at 20 s on the computer and answered within 25 s,
    under the apps' own wait for a read, so a computer busy with the agent's work reads as slow (`machine.timeout`),
    never as the server being away: the branch and what it came from (and, when that isn't the remote's newest, the
    line saying so, §3), the whole change since the base (committed or not, new files included), what isn't committed
    as `git status` letters it (with its lines), and the branch's commits since the base as a line of nodes. Any row
    opens its diff in a tab beside the conversation (an uncommitted file's, a commit's `git show`, everything's),
    unified or side by side from the diff's own head. The sky rises behind it from the section's foot, with the agent
    standing on it.
  - **Files**: the worktree's tree, the files git tracks and the new ones it doesn't ignore (`ls-files -co
    --exclude-standard`), changed ones marked with Changes' letters and their folders open at first, and a search by
    path. A file opens in a tab beside the conversation (`codeSessionFile`): never one git ignores, a `.env` one or
    one reached through a link out of the worktree (each step resolved on the computer), only its first 512 KB, and a
    binary one only said to be one. Searching the worktree's contents from here comes later: Files searches by path,
    and an open file searches itself.
  - **The computer**: the agent's computer as its computer dialog shows it (live, "Take control", full screen; a Mac's
    browser page). The worktree's server runs there on a port only that agent reaches (0096), so its screen is the
    preview. It stands in the agents' fine sky. While the agent works on another computer than the session's, a cover
    says so and nothing streams: that screen isn't the session's. The conversation's browser, desktop and phone cards
    are one line there ("See on Screen", `ScreenPanelContext`, `PhoneScreenLine.tsx`) that brings its section into
    view. Its line says how many people watch; naming who watches when the screen is at its cap of viewers comes later,
    since the stream broker runs per server process and one replica's list would be wrong.
  - **Commands** (addendum 2026-12-08, `CodeCommands.tsx`): what the agent runs on its computer, as a terminal reads,
    so a person follows it while it works: each command its CLI runs (`cliTool` verb `run`, §7) as its prompt line
    (`$ bun test`), what it printed under it, and how it went (running for how long, how long it took, tests passed and
    failed, a failed command's exit code), which conversation ran it when the session has several open, and its header
    line the command running now or how many ran. Read only: the agent never types here, and the person's own shell is
    the Terminal. The running ones are the conversation's live events: `agent.step` with the CLI's line, and
    `agent.tool.output` by its call (`toolUseId`) with what it prints, masked, at most 64 KB a command
    (`BRAIN_LIMITS.toolOutput`). Codex streams it while the command runs (the app-server's
    `item/commandExecution/outputDelta`, now read: the runner sends the command as it starts, `tool_started` with its
    input, then `tool_output` whole lines at most every 250 ms, redacted, `BRAIN_OUTPUT_EVERY_MS`); Claude Code's
    stream-json says a command's output only in its result, so it shows once the command ended. The ones before the
    page opened are the session's runs' steps (`codeSessionCommands`, `GET …/code-sessions/{id}/commands`: the newest
    60, oldest first, each with the start of what it printed, `CLI_OUTPUT_MAX`), read again as a run of the session
    ends. Only in a code session (`cliLines`), never in background work.
  - **A phone** (§18): each phone the session shows, live as the phone's own page shows it, watched by whoever may use
    it, and by everyone in the session once it was allowed for the session, controlled only by whoever may use it; its
    ⋯ takes it out of the session.
    "+ Screen" lists the phones the person may use, with where each is and its state (one already in the session says
    so); picking one shows it in the session for everyone in it.
  - **Terminal**: a shell on the agent's computer opened in the worktree (the terminal of 0058 §6, with a folder), for
    running a script; the AI doesn't run there. It opens a shell only in a session where the person opened it (until
    then it stays folded and says what it does), and its shell lives on while it is folded. Where the computer's
    terminal is off, it offers the app's way to turn it on (`ToolOffWayOut`: whoever paired it turns it on there,
    anyone else asks them). Only who may drive that computer opens it, and a server that screens sessions keeps
    terminals off. The stream takes a `cwd` (`TERMINAL_CWD_PROTOCOL`, 76) that the server sets from the session
    (`/api/terminal?…&session=`, checked with `requireCodeSession`) and the runner resolves inside the agent's folder;
    an older runner opens the shell in the agent's folder and the pane says so (`cwd_ignored`). The pane is xterm
    (keystrokes as binary frames, `resize` as text).
- **A beta notice, once.** The first time a person opens the Code page on a browser (`CodeBetaDialog`), a dialog
  says the mode is in beta: the title's block drops on the home's sky, and what the mode is reads as a diff, the
  lines it adds and the ones it takes away. Every way out goes on.
- **Tabs beside the conversation** (amended 2026-12-06). Under the session's header (`SessionTabs.tsx`): its
  conversations (§16), which never close, then each file opened from Files, each diff opened from Changes (a change, a
  commit, the whole branch; a file's diff opens the file itself), each terminal opened there (a shell of its own, as
  the Terminal section's) and each phone recording or screenshot opened from its line (§6, `:capture:<artifactId>`), in
  a row that scrolls sideways; what doesn't fit is also under "More", and "+" opens another conversation or a terminal.
  The keys move as in a sheet's tabs: the arrows, Home and End, Delete (or Backspace) closes, Shift+F10 opens a tab's
  menu. The ones off screen stay as they are (what was typed, a shell's output), and a conversation off screen marks
  nothing read and keeps its notices. The open files, terminals and captures come back with the session for that
  person (`STORAGE_KEYS.codeTabs`: read when it opens, never followed from another window, which would take the other's
  kept shells; forgotten when it closes). Leaving the page with a file not saved asks first (a reload or closing the
  window: the browser's own question).
- **Terminals per session** (amended 2026-12-06). The computer counts an agent's terminals by group
  (`TERMINAL_GROUP_PROTOCOL`, protocol 107: `stream.open`'s `group`, a session's id or `own` for the agent's own
  folder): 3 in each session (`terminalsPerSession`) and 3 in the agent's own folder (`terminalsPerAgent`), within the
  computer's 10 in all. One more is refused with the cap it met (`terminals_session_full`, `terminals_own_full`,
  `terminals_machine_full`; the viewer is closed with `STREAM_CLOSE.tooMany` and that code), which the web and the
  phone app say in words. The runner numbers a group's terminals (the lowest free number, kept while it lives), lists
  them (`terminal.list`) and ends one (`terminal.end`): root's ops in system mode, never held back by a computer busy
  with agents' work. "+" reads the session's count from its computer each time it opens (`GET
  …/code-sessions/{id}/terminals`, `code-session-terminals.ts`, for a reader of the session who may drive that
  computer), and at the cap lists the open ones to close one: whoever opened it, who opened the session or an admin
  closes it (`DELETE …/terminals/{terminalId}`; `code_session.terminal_not_yours` for anyone else). Closing the session
  ends its terminals (§17). An older runner counts by agent as before, and the list says it can't (`supported: false`).
- **A terminal knows the agent's sign-in.** A terminal as the agent (the Terminal section's, a tab's) starts with the
  one variable that points Claude Code or Codex at the account the agent thinks with (`AccountManager.terminalEnv`), so
  the CLI typed there is signed in as its turns are; who may open that terminal already is who may reach that
  sign-in (0059 §8). Read when the shell starts: after the agent's account changes, a new terminal has the new one.
  Not for an account root keeps for several agents or a plan's key (they never leave root for a shell), nor for the
  CLIs that keep their sign-in under the XDG folders, which the shell's other programs read too.
- **A terminal outlives the page.** Each terminal of a session has a name for the person (its tab's, the Terminal
  section's), sent with its open (`keep`, protocol 77, the person's id put in front by the server): the runner keeps
  its shell when the viewer's socket drops and the same name comes back to it, shown its last output (256 KB) and
  sized again so a full-screen program redraws. Closing the tab ends the shell (`end`); nobody back in 30 minutes
  ends it too, and the limits per agent count it meanwhile. The tabs of terminals come back with the session's.
- **A person edits a file.** A file's tab is an editor (CodeMirror 6, loaded with the first file: line numbers, the
  language its name says, undo, search). Whoever is in the session and its agent answers saves (`saveCodeSessionFile`, `PUT …/file`), since
  they could ask its agent for the same change: written as the agent by the runner's own file op (the file's mode
  kept, never into a `.git` folder), only over a file the session shows whole. A read says what the file holds
  (`rev`, git's blob hash) and a save says which one it started from: a file the agent wrote meanwhile is refused
  (`code_session.file_changed`) and the person chooses, theirs over it or the computer's. With nothing unsaved the
  tab follows the computer while the agent works. The agent isn't told of a save: the change is in the worktree and
  in `git status`, where its tools read it. A person's save, like their terminal, isn't held to the session's one
  writer (§15).

**A computer lent for a session** (addendum, decided 2026-12-06; built later). The home opens a session on its agent's
own computer, and that stays so: there is nothing to pick there. But an iPhone app is built on a Mac with Xcode (ADR
0042 §11, §12), and that Mac is often a person's: the one the iPhone is plugged into. So a session may move to a
computer its agent may use for the session's person, with that computer's owner's consent:

- the agent says in the conversation why its work needs that computer, and the session's person agrees;
- the owner is asked as for any device, with the request bound to the session (`device_access_requests.code_session_id`,
  §18, with no phone), and answers Allow for this session, Always or No.

Once allowed, the session's worktree is made there and that computer is the run's place: `placeIn` takes it while the
loan holds, read on every run and call as today. Its owner is kept on the session as the lender, in a column like
`missions.machine_lent_by`. The agent works there as on any person's computer (ADR 0025, 0042): in its own folder, under
that computer's rules. The session's people get the worktree through the overview (Changes, Files); that computer's
screen and terminal stay under its own rules (who may drive it, ADR 0058), and the lender's own desktop is never shown.
The loan ends with the session, when the owner takes the computer back, or when its rule no longer lets the session's
person use it; the place then says so in words, as when the agent moves, and never works in the agent's own folder
instead.

§18 already provides the request column, which works for a computer; `sessionAllows`, which reads a computer's rows
only where there is no phone, so a phone's yes never lends its host; and `CodeSessionContext.id`, for the place to find
the loan. A mission is no precedent: it runs on its agent's own computer, and `missions.machine_lent_by` only says
whose that computer is. Where no Mac is near, Android on a person's computer and the web preview opened by its address
come later.

### 5. Git through the agent, so any host and flow works

There is no git button: the person asks the session's agent in words in the conversation (commit, push, open the pull
request, merge), and it does it with the tools it already has, on any host, or the person runs it in the terminal.
Nothing about a session changes the rules: a merge stays an approval (`merge` is always sensitive), asked in the
conversation like any other. The overview's Changes reads where the branch stands (`codeSessionGit`). With CI on
GitHub, a failing check on the session's branch comes back to the agent as a notice in the session, so it reads the log
and fixes it.

### 5a. Keys

The page's keys, with ⌘ on Apple platforms and Ctrl elsewhere, none one the browser keeps for itself (`shortcuts.ts`):
⌘P finds a file of the open session (Files' search, the section opened for the page when it was folded), ⌘J goes to
its Terminal section, opened and in view with the cursor in it (on a Mac, pressed with the cursor already there, it
folds the section away and the shell runs on), ⌥⌘N starts a new session (the home with the caret in its field), ⌥⌘↑
and ⌥⌘↓ open the session above or below in the list. The page catches them on their way down, before the focused
control's own keys; each piece answers its own, and the buttons say theirs in their tooltips. Off Apple, Ctrl+P and
Ctrl+J typed in a terminal or on a screen the person controls stay there (a shell's own keys; `keyStaysThere`); on
Apple ⌘ is no shell's, so the page keeps both. ⌘W and ⌘T stay the browser's: a tab of the session closes with its ×,
Delete or its menu. The tab row takes the arrows, Home and End, Delete (or Backspace) and Shift+F10 (§4), and a
section's header Alt+↑ and Alt+↓.

### 6. Claude Code's own subagents and skills, and the repository's

A session's turn tells the runner it is one (`codeSession` on `brain.turn`): on the agent's own Claude Code (not a
shared sign-in, not the owner's MCP servers, which already keep everything) the turn also gets `Agent` (its
subagents, with the turn's tools and permission mode), `Task` (its name before 2.1.63) and `Skill`. The worktree's
`.claude/agents`, `.claude/skills` and `.claude/commands` load as a plugin (`--plugin-dir`, `repoPlugin`): copied
into the turn's folder as regular files only, never through a link, each Markdown file without the frontmatter keys
that would act outside the turn's checks (`hooks`, `mcpServers`, `permissionMode`, `allowed-tools`), and nothing
else of the checkout's `.claude/`, so its settings (hooks, allow rules, env) stay unread as ADR 0117 wants. Only on a
Claude Code the runner knows takes the plugin (2.1.63 or newer, `REPO_PLUGIN_MIN_CLAUDE`).

The turn also gets `Workflow`, Claude Code's scripted workflows of subagents, with `enableWorkflows` in the runner's
own settings for the turn: the CLI still offers it only where the account's plan has it. A workflow's call is one
line in the session ("Ran a workflow" and what it does: its name, else its script's `meta`), its subagents' work
inside it. While they work, subagents and workflows are in plain sight: the runner reads the CLI's task events
(`tool_progress` on the wire, `agent.tool.progress` to the apps) and the conversation shows each subagent's call now,
a workflow's agents and how many are done; the line over the composer and the list say it in words. A turn waits for
the work it started in the background (up to an hour), so its result reaches the conversation. A call whose work goes
on in the background ends, live and on the trail, when that work ends, with that time.

Files and pictures stay in the session's panel: `upload_file` and `export_file` aren't given to any brain in a
session (`CODE_SESSION_HIDDEN_TOOLS`, applied by the Tool Gateway's list and call), a screenshot taken with `share`
isn't shown there (`shareSavedFile`), and its brief says not to paste screenshots.

**A phone's recording and screenshot** (addendum 2026-12-06). A phone isn't on the computer's screen beside the
conversation. So in a session, what a phone records (`phone_record`, `phone_flow` with `record`) and its screenshots
(`phone_screenshot`) go to the Drive in the session's conversation, as they do elsewhere, under the same permission
("Write files") for any agent there: without it the file stays saved on the computer and the answer says how to ask for
it. Each is marked a capture on the tool's file (`capture`: video or screenshot, with the phone's id and name, and a
recording's length), which reaches the reply's `meta.artifacts` through the usual path, for executor runs and bridge
calls alike, with no new event. The agent reads that the people in the session see it with its reply. On the web the
conversation draws it as one line ("Recorded <phone>'s screen", `PhoneScreenLine.tsx`) that opens it in a tab of the
session (`CodeMediaTab`, kept with the session's tabs as `:capture:<artifactId>`); nothing opens by itself. The phone
app shows the chat's video and picture cards. A browser's or a desktop's screenshot stays as before: the person sees
that screen itself.

### 7. The brain's own tool calls, one line each

In a code session each call the CLI makes on its own (read, search, edit, write, run, fetch) is one line of the run's
work, as in a terminal: a `context` step `cliTool` (`packages/engine/src/cli-tools.ts`: verb, target relative to the
worktree, counts such as lines added and removed or tests passed, an output excerpt masked), written when the call
ends. A `context` row keeps them out of what counts calls: cost brakes, outbound and exit checks and continuation
(`runCalls` reads tool calls only). The readers of past work read them (amended 2026-12-06), through one rule
(`cliWorkSql`, `cli-work.ts`) and under each reader's own rules, as one summarized line each (verb, target, counts and
whether it went well), never their output, and never a read, a search or the plan tool (§14), which aren't work:
"Recent actions" in the session, "Your recent work" in the agent's other conversations (in a part of its own, so they
never crowd out the rest, the session named by its title, §19), `search_context`'s own earlier steps (matched on tool,
target and what they were for), the learning job and "Where you left off" (§3).

Live, `agent.step` carries the line at its start (the runner now sends the input with `tool_started`, Codex's commands
included since 2026-12-08) and at its end (`ended`, `failed`), and a command's output follows by its call
(`agent.tool.output`, the overview's Commands, §4). In a session's conversation the agent's work is the conversation
itself: it shows with the work summary off, whichever brain did it (`CodeConversation` around the conversation's rows,
`useShowsWork` in the apps), in a block closed like every other (the diff and the screen say what changed). Elsewhere they stay off the trail (ADR 0032
addendum: a row per call on every turn of every chat is not worth its writes). A run that answers on the way lists
under each reply only the work that led to it (`replySteps`, and the reply's own summary counted from the reply
before), and in a session the computer's permission check that let a command through at once is no line of its own
(the command is the brain's own line, or a subagent's work); one that waits on a person or refuses stays.

### 8. A failing check comes back to the agent

The GitHub App subscribes `check_run`. A check that completes failed, timed out or waiting on an action, on an
`agentes/` branch, becomes a `github_check` notice in the open session on that branch (from its agent, waking it with
trigger `dm`): which check, on which PR or commit, the link and the check's own output as outside text. It goes to the
conversation whose turn last pushed the branch (`push_thread_id`, §16), else the main one. It asks the agent to read
the log, fix it in the worktree, run what failed, push again and say what it changed, or to say so when the change
didn't cause it. Once per session, commit and check name, across the session's conversations. The session keeps the
pull request opened from its branch (`open_pull_request`, and `pull_request` opened or merged).

**Milestones where it came from** (addendum 2026-12-06). A pull request opened or merged from the session's branch, and
the session closing, are told once each to the conversation the session was opened from (§11), so the people there
know where the request got to and its agent can answer "is it done?" there. Each is a quiet `code_session` notice from
the session's agent (`tellCodeSessionOrigin`, `wake: false`): it wakes nobody, and the agent reads it on its next run in
that conversation. It is claimed on the session's main root (`meta.codeSession.told`) in the notice's own transaction,
so two events never tell it twice, and a merge whose opening went unheard is told as the merge. Only while that
conversation is live and the agent still answers there. A closed session's merge is told too: its branch stays, and
people merge after closing. The opening is told from the agent's `open_pull_request` or the host's event; a merge only
from a host that sends a merge event (GitHub's `pull_request`). No model writes a summary on close: the "closed" notice
says who closed it and that the branch stays.

### 9. Notifications

A message in a session notifies as in a channel thread, named by the session (`label`) and with `codeSessionId`, so
the apps open it on the Code page. A device request asked in a session (§18) carries `codeSessionId` too; it still
opens the device, whose card decides it.

### 10. On the phone

The phone app has Code as a row of You, with the same API and the conversation as the chat's own thread screen
(real navigation: each place a pushed screen with the system's back).

- The list leads with the sessions that wait on the person, then the rest by project, each with its agent's face. A
  working session says what its agent does there right now, in words with its orbit: the agents' status line, only
  while that work is in this session's channel. Otherwise its state in words. A row opens the session's conversation.
- A new session is a pushed form (what to do, the agent, where it works). "Where to work" is its own pushed screen,
  and starting replaces the form with the conversation.
- The conversation hides the root as a task's does. Its pill, marked with the code's symbol, shows the session's name,
  then its state and branch (without the agent's `agentes/<handle>/` prefix), and opens its code. It says "working"
  from the live run at once and reads the session again when the run ends. The bar holds one button besides "…", the
  agent's computer (the computer screen the phone already has): with two, a 393-point phone left the pill a few
  letters of the name. The "…" is the session's: who is in it, its pull request, closing it.
- The session's code is one pushed screen with Git and Files as a segmented control: where the branch stands, its
  changes and its commits. Folders, read-only files, diffs and who is in the session are screens of their own.
- The app hears `code_session.updated`, as the web does.
- Of §15–§19 the phone app has the device request asked in a session (its line and "Allow for this session", §18), the
  milestones (§8) as lines in the conversation they are told in, and the terminal's new ends (§4). The session's phones,
  its other conversations and its captures as tabs are the web's for now.

### 11. A session suggested in the chat

When a person asks an agent that can have a session (`worksInSessions`) to change code in a project (fix a bug,
build or refactor something) in a conversation outside a session, the agent suggests a session instead of changing the
project there. Questions, explanations and quick looks it still answers in the conversation. A task's conversation
and a mission's thread are already the place for their work (a mission has a worktree of its own): there it never
suggests one and makes the change as before.

- `suggest_code_session` (`code-suggestions.ts`) takes the project (`owner/name` on GitHub or a project's name on the
  computer) and a short title, and is checked as a session would be (the agent's repository list, a project's name).
  It is listed only for those agents, in runs a person can answer, and hidden in a session (`CODE_SESSION_HIDDEN_TOOLS`);
  "How you work" says when to use it only where it applies (`CODE_SESSION_LINE`). It talks, it doesn't work: it isn't
  a step of the reply's work, and a run that only suggested hasn't started the change.
  "How you work" asks for it before `work_in_background`; a run that moved itself to the background first still
  answers the person's request, so it may suggest, and its report carries the card where they asked.
- The suggestion rides on the agent's reply (`meta.codeSuggestion`, as a mission's link does): the project, the title,
  the words of the message the run answered and who wrote them. The apps draw it as the chat's request card, kind
  `code` ("Sugere uma sessão de código"), with "Ver o pedido" opening those words, "Abrir sessão" and "Fazer aqui".
- Only the person who asked decides; anyone else reads who it waits for. "Abrir sessão" makes the session as that
  person, their words its first message and the suggestion's title its name, and remembers the message it came from
  (`meta.codeSession.from` on the root): the session's page leads back to it ("Aberta da sua conversa com o Leo"), for
  whoever can open that conversation. The suggestion is taken first (`opening`), so a second click opens nothing; a
  session that can't open leaves it waiting again, and the error says why.
- "Fazer aqui" keeps the work in the conversation: the agent is told and woken there. Either way the agent reads what
  was chosen as a `proposal_result` notice, which people never see (the card says it). Each change of the card reaches
  the apps as `code.suggestion`.
- The conversation it came from is the session thread's context range (ADR 0029; addendum 2026-12-06): written with
  the session (`insertOriginRange`), it is the thread's root when the suggestion was made in a thread (the agent reads
  the rest when it needs it), else the last 20 or fewer top-level messages of the 24 hours before the suggestion,
  ending at it. Like any range, it is read only while everyone in the session can see where it comes from
  (`rangeStillVisible`), as "# Where this session comes from". The session's own agent has that conversation cited in
  its brief (`originCitation`; a DM never by its name) and may read more of it with `read_conversation` while everyone
  in the session reads it too (`peopleAllIn`).
- Its milestones (§8) are one live card there (`CodeSessionLinkCard`, `GET …/code-sessions/links/{messageId}`): each
  session's newest, with its title, project, the size of its change and its state in words (open, a pull request,
  merged, closed). It opens the session for its members while it is open; anyone else who reads that conversation sees
  where it got to. The older milestones stay lines, and the phone app shows each as a line.

### 12. Code only where it has anything

Most workspaces have no agent that programs, and for them Code would be an empty page in every menu. The overview says
whether it has anything for the person (`OrgOverview.code`, `hasCodeWork`): an agent they can start a session with
(`worksInSessions`, not archived) or an open session they take part in, whose agent may have left since.
Only then do the apps offer it (`offersCode`, `offeredTools`): the sidebar's More and its setup dialog, ⌘K, and Eu on
the phone. A person who put Code in the sidebar's list keeps it there. The address still opens the page, which says
what is missing, and a session's links keep working.

### 13. Any git host, and in the person's name (addendum 2026-11-24, ADR 0227)

A session works on a repository of any git host the workspace connected: GitHub's `owner/name`, or another host's with
the host first (`gitlab:group/project`, `bitbucket:workspace/repo`, a git server's `git:team/project.git`), by name or
by its address. A project only on the computer stays a plain name.

When the person who asked connected that host as their own account (ADR 0099), the session's work on its repository
goes out as them: the commits are authored with their name and the host's no-reply address for the account, the
branch is pushed with their token, and the pull request is opened with it. Their token stays on the server; the
agent's computer gets a name and an address for that turn. A host refusing their token, a run nobody asked for or a
person with no account there: the workspace's connection, as before (ADR 0227 §5).

### 14. The plan pinned on top, as a mission's (addendum 2026-12-02)

People follow a mission's progress by its plan's boxes. A session shows the same: the plan its CLI keeps (Claude Code's
`TodoWrite`, Grok's `todo_write`, the whole list each time) is the session's, in the mission plan's words (`todo`,
`doing`, `done`; a cancelled item leaves it), pinned over the conversation with the mission's look: whose plan, how
far (the mission's strip), and its boxes. It folds to that one line. On the phone it stands where an open mission's
card does, with the mission screen's steps. A session whose brain keeps no such list shows no plan.

The executor keeps each list as its call lands, in order, on the session's row (`code_sessions.plan`, migration
`0388_code_session_plan`); the same list again writes nothing, and a change tells the session's people
(`code_session.updated`), so the plan moves live.

Code: engine `cli-tools.ts` (`cliPlanOf`), `code-sessions.ts` (`recordCodeSessionPlan`, the view's `plan`),
`executor.ts` (`keepPlan`); server `routes/app/code-sessions.ts`; client `code/types.ts` (`CodeSessionPlan`); web
`components/code/CodePlan.tsx`, `missions/MissionBits.tsx` (`PlanBoxes`, shared with the mission's plan card),
`code.css`; phone `features/coding/PlanCard.tsx`, `missions/PlanSteps.tsx` (shared with the mission screen),
`chat/ChatScreen.tsx`.

### 15. One writer at a time (addendum 2026-12-06)

A session's conversations (§16), Claude Code and Codex tasks and its agent's turns all work in one worktree, and two of
them changing its files at once would mix their edits. So the worktree's files change one turn or task at a time
(`code-session-write.ts`):

- **The claim.** A run in the session claims the write as it starts (`codeSessionContext` with `claimFor`,
  `claimCodeSessionWrite`), under the same advisory lock as the computer's line of tasks: it writes when it already did,
  or when no other run in the session holds it (queued, running, or waiting on an approval or on input) and no Claude
  Code or Codex task of the session is live, waiting in line included. The holder is `code_sessions.writer_run_id`, and
  nothing releases it: a run that ended, or moved out of the session, holds nothing. A run waiting on a person still
  holds it. The session's people are told when the write changes hands in a session with more than one conversation.
- **The others plan, on every brain.** A turn that doesn't hold it only reads, plans and answers. A computer brain's
  turn thinks in plan mode (`codeSessionTurnPermissions`, in the server's turn permissions); a "Files only" Claude Code
  turn gets the locked turn with our file tools instead, since Claude Code's own files mode edits by itself. An API
  brain's tools refuse what changes files (the sandbox's session gate): `write_file`, `import_file` and
  `run_skill_script` are refused, `run_code` and a shell `start_task` run only when the command only reads, and each
  refusal names who has the worktree (`READ_ONLY`, `whoWrites`). Each such turn reads a block saying so ("# Changing
  files in this session", `codeSessionTurnBlock`), per turn and out of the cached prompt, and the plan it keeps isn't
  pinned (§14: only the writer's is).
- **The queue for CLI tasks.** A Claude Code or Codex `start_task` for the worktree waits in the computer's line
  (`claimQueuedTask`) while the session's writer run or another write task of the session holds it, and starts when
  that ends (`codeSessionQueueToKick`, as the run ends or is stopped). Started by the turn that writes, it starts once
  that turn ends; from a turn that only reads, one that names a `computer` is refused. The agent is told it is queued,
  and woken in its conversation when it finishes.
- **What people read.** Under a conversation's composer, while another conversation or a task changes the files, that
  this one only reads until that is done (the session's read gives `writer`). A conversation that only read isn't woken
  when the write frees: the person asks again.

People's own edits stay outside the rule: a file saved from its tab (§4) and what they type in a terminal are theirs,
as before. Several turns writing in one worktree at once, or several worktrees of one request, are not part of this.

Code: engine `code-session-write.ts`, `code-sessions.ts` (`codeSessionContext`), `sandbox-tools.ts` (`sessionGate`),
`machine-tasks.ts` (`claimQueuedTask`), `cancel.ts` and `mission-worktree.ts` (the line walked as the writer ends),
`context.ts`; server `engine.ts` (`turnPermissions`); web `CodeSessionView.tsx` (the line under the composer);
migration `0408_code_session_work` (`writer_run_id`).

### 16. More conversations in one session (addendum 2026-12-06)

A person may want another line of work on the same branch (a question, a review, a test) without mixing it into the
first conversation. "+ Conversation" (the tab row's "+") opens another conversation in the session
(`createCodeConversation`, `POST …/code-sessions/{id}/conversations` → `{ rootId, n }`): a new hidden root in the
session's channel (`meta.codeSession.conversation`, numbered from 2), in the same worktree and on the same branch, once
the worktree is ready, for whoever may post in the session; at most 20 (`CODE_SESSION_CONVERSATIONS_MAX`, counted on
`code_sessions.conversations`; `code_session.too_many_conversations`). What people send there goes to the session's
agent in that thread, as in the main one (§2).

Each is a thread of its own, so it has its own runs and its own CLI session, and starts without the others' history.
Its brief says which conversation it is, and while there are several each turn reads that they share the worktree and
branch, so it looks at `git status` and `git log` before it changes anything. One of them writes at a time (§15). The
session's read lists them (`conversations`: the root, the number, who opened it, and working, waiting on the reader or
idle); on the web each is a tab, and one off screen marks nothing read (§4).

Names and closing (amended 2026-12-08). A conversation is named by its thread's title (`threads.title`: the thread
assessment's, or a person's), else its first message from a person cut to one line (`firstLine`, 48 characters), else
its number; the main one too. Whoever may post in the session renames one in place on its tab (a double click, F2 or
its menu's "Rename"; `renameCodeConversation`, `PATCH …/conversations/{rootId}` `{ title }`, at most 80 characters,
`thread.title_too_long`; an empty name gives the automatic one back), which the assessment never writes over
(`titleAuto` false). An added conversation closes from its tab's × (`setCodeConversationClosed`, `POST
…/conversations/{rootId}/close`): its thread closed for everyone (`threads.state`, `closed` in the list), off the tab
row, its messages kept, and it opens again from "+" › "Closed conversations" (`…/open`) or, as any closed thread, with a
person's reply in it. The main one never closes (`code_session.main_conversation`): closing the session does (§17). One
whose agent is at work there closes only once the person says to stop it (a menu at the ×, "Stop and close",
`{ stop: true }`; else `code_session.conversation_working`), which stops its runs as the person's stop does. Each
change is `thread.updated` in the session's conversation and `code_session.updated` for its people. Deleting a
conversation comes later.

A push of the session's branch through the git proxy (exactly one branch) records the conversation of whoever has the
worktree for changes then, else the main one (`recordCodeSessionPush`, `code_sessions.push_thread_id`): a failing check
is told there (§8).

Parallel work in separate worktrees, as child sessions of one request, comes later.

Code: engine `code-sessions.ts` (`createCodeConversation`, `codeSessionConversations`, `renameCodeConversation`,
`setCodeConversationClosed`, `recordCodeSessionPush`),
`code-session-write.ts` (`conversationOf`), `git/proxy.ts`, `git/github-events.ts`, `context.ts`; server
`routes/app/code-sessions.ts`; web `SessionTabs.tsx`, `CodeSessionView.tsx`; migration `0408_code_session_work`
(`conversations`, `push_thread_id`).

### 17. Closing keeps uncommitted work (addendum 2026-12-06)

Closing a session used to remove its worktree with whatever wasn't committed in it. Now closing answers at once: the
session leaves everyone's list, its conversation is archived and where it came from is told (§8). Its work ends after,
in the background (`closeCodeSessionWork`, one close at a time per session in a process):

1. its runs stop (`code_session_closed`, a system stop: what they were sent gets no run of its own, and nothing runs in
   a closed session, `handOn`), and its computer stops its tasks;
2. device requests still waiting in it expire (§18), and its terminals end on the computer (§4);
3. its worktree leaves the computer with `mission.worktree` `remove` and `save` (`WORKTREE_SAVE_PROTOCOL`, protocol
   107). What wasn't committed, tracked changes staged or not and the untracked files git doesn't ignore (never the
   files `ensure` copied in, nor what is uncommitted inside a submodule), is first kept as one commit on top of the
   branch's head, on `refs/agentes/sessions/<id>/saved` (`codeSavedRef`): built in an index of its own, so the branch,
   the index and the files don't move; never signed and never pushed; by whoever the repository names, else the agent.
   `code_sessions.saved_sha` records it, null when there was nothing to keep. The branch stays, as before.

When the work can't be kept (`save_failed`), nothing is removed: the worktree stays on the computer, and the session
stays `ready` with why (`worktree_error`, for operators). A computer offline or not answering in time (10 minutes)
changes nothing. Either way, when the computer comes back (`ensureCodeSessionsOn`), the worktrees of sessions closed in
the last 30 days that are still there are removed, one after another, the work kept first. The runner runs the calls
for one worktree one at a time, and a `remove` asked again after its work was kept answers that commit and keeps nothing
again: work kept on a ref is never replaced.

For 30 days, the brief of the agent's later sessions of the same repository on that computer says such work is kept
and how to find it (`hasSavedWork`: `git for-each-ref refs/agentes/sessions`, `git show --stat`, `git cherry-pick
--no-commit` when a person asks for it back). The refs themselves are never pruned. A computer older than 107 removes
the worktree with what wasn't committed in it, as before; the close menu's hint says which (`savesOnClose`). Closing
with files not saved in their tabs asks first. Reopening a closed session comes later.

Code: engine `code-sessions.ts` (`archiveCodeSession`, `closeCodeSessionWork`, `stopCodeSessionWork`,
`closeCodeWorktree`, `hasSavedWork`), `run-inbox.ts`, `machine-tasks.ts` (`cancelOrgTasks` by conversation),
`cancel.ts`; adapters `machine-protocol.ts` (`WorktreeSaved`, `parseWorktreeSaved`); runner `mission-worktree.ts`
(`saveUncommitted`, `worktreeLines`); migration `0408_code_session_work` (`saved_sha`).

### 18. The session's phones (addendum 2026-12-06)

A change to a mobile app is shown on a phone, so a session keeps the phones its work shows on, beside its agent's
computer.

- **On the session.** `code_sessions.devices` holds each phone, who added it (a person or the agent) and when. At most
  4 are shown (`CODE_SESSION_DEVICES_MAX`; `code_session.devices_full`). A phone a person took out stays, marked
  `removed`, and a phone removed from the workspace is left out when read. The run's place names the session for its
  own agent (`CodeSessionContext.id`), so every brain reaches the same phones; they are read fresh where they are
  needed (the phone tools, the agent's block, the session's read), never copied into the place.
- **Joining and leaving.** A phone joins on the session agent's first successful use of it there: installing, opening,
  a flow, a recording, a screenshot, its log, or starting a simulator (an agent called in never adds one). It also
  joins when a person in the session whom its agent answers adds one they may use themselves, or one the session may
  already use ("+ Screen", `POST …/code-sessions/{id}/devices`). A person takes one out (its section's ⋯, `DELETE
  …/devices/{phoneId}`). The agent never brings back a phone a person took out, and its answer says so; a person
  adding it again does. Closing the session ends all of it.
- **One phone, no name.** `phone` is optional on every phone tool, in one schema for every run, so tool lists and prompt
  caches stay the same as phones join. Left out, it means the session's only phone; with several, the tool names them;
  outside a session, or with none, it asks as before. A name is matched among the session's phones first.
- **Consent for the session.** An agent in a session that may not use a phone for the person asks for that session
  (`device_access_requests.code_session_id`), one open request per session and phone, whoever asked.
  - The owner's card, on the web and the phone app, says it is for a code session, and that everyone in it, now or
    later, sees the phone's screen while the session is open. The owner answers Allow for this session, Always or No.
  - A yes lets that session's agent use the phone for anyone in the session, and lets the session's people watch it,
    until the session closes. Watching only: taking control still needs the person's own permission.
  - It counts nowhere else (`sessionAllows`): the person's own checks and the devices list ignore it.
  - The owner adding their own phone to the session is the same yes.
  - It ends when the session closes (its open requests expire), when the owner takes the phone out of the session, or
    when the owner or an admin presses Stop while that session's agent holds it.
  - An answer resumes every run of the session's agent waiting for that phone in the session, not only the one that
    asked.
  - A phone's yes, in a session or not, never counts for its host computer.
- **Watching.** The session's read lists its phones with whether the reader may watch each there, by their own
  permission or the session's. The phone's stream takes the session (`/api/phone-screen?…&session=`, for a reader of
  the session, kept on the server and never sent to the computer), and every access recheck reads the session, the
  phone in it and the consent again. The cap of 4 viewers per phone counts every viewer.
- **What the agent reads.** One block for every brain, "# This session's phones" (`codeSessionDevicesBrief`), read
  again by a resumed CLI only when it changes: each phone's name, kind and computer, and whether a build made in the
  worktree reaches it (only on the session's computer). It also gives the order of the work: build in the worktree with
  the project's own command, install that build (`phone_install`), open it (`phone_launch`), and show it working
  (`phone_flow` with `record`, `phone_screenshot`), whose captures come with the reply (§6). Only in a workspace that
  has phones.
- **In the conversation.** A run's phone calls go on its reply as `meta.phone` (the phone each one reached), drawn on
  the web as one line per phone ("Tested on <phone>") that brings its section into view; the overview turns to a phone
  the agent uses once per run (§4).
- **No runner change.** The session's id and its consent stay on the server, never in `stream.open`.

Code: db `schema/code.ts` (`CodeSessionDevice`), `schema/machines.ts`; engine `code-session-devices.ts`,
`code-session-events.ts`, `code-sessions.ts` (`addCodeSessionDevice`, `removeCodeSessionDevice`), `devices.ts`
(`sessionAllows`, `sessionShowsPhone`), `device-resolve.ts`, `device-waits.ts`, `device-tools.ts`, `context.ts`,
`streams.ts`, `executor.ts` and `run-tools.ts` (`meta.phone`); server `routes/app/code-sessions.ts`,
`realtime/streams.ts`; client `code/*`, `lib/devices.ts`; apps the device request card (web `DeviceNotice.tsx`, the
phone app's `devices/notices.tsx`) and the overview's phone sections (`CodePanel.tsx`, `CodeScreen.tsx`,
`PhoneScreenLine.tsx`); migration `0408_code_session_work` (`devices`, `device_access_requests.code_session_id`).

### 19. A session in its people's other conversations (addendum 2026-12-06)

A session's work stayed in the session: in the conversation it came from, or in a DM with its agent, the agent didn't
know it had done anything. Now a session's work and memory may be repeated where some person reads and everyone who
may read there also reads the session (`sessionsReadByAll`, `code-session-readers.ts`): "everyone who may read there" is
`everyReaderSql`, the whole workspace for a public channel (ADR 0017), and readers come from membership, so a person
taken out of a session stops counting at once. Never in a background run, whose work goes on (`hand_off`) to
conversations other people read. That covers:

- "# Your code sessions" (`codeSessionsBlock`): the agent's open sessions everyone there also takes part in, at most
  20, newest first, each by its title with its repository, branch and thread, its plan, pull request and size, and
  whether it is at work, so asked about one it answers from that and reads it with `read_conversation`. Per turn; not
  in a session's own conversation, between agents or in a routine's task;
- memory recall (`withSessions`) and `search_context`: what was kept in a session reaches there too, bounded to the
  agent's 200 newest such sessions;
- `ownPastSteps`, "Your recent work" (its CLI's lines included, §7) and `read_conversation`.

In a session whose only reader is the person (`onlyReaderOf`), "everywhere" is theirs alone, as from their DM.
Sessions are named by their title, never by their conversation's internal name (where a message is, its links, the
memory page). The memory page keeps a closed session's items for its members (`memoryVisibleChannels`), since its agent
still recalls them where everyone reads the session. Nothing is backfilled: "everywhere" items saved in a session before
stay agent-wide.

Code: engine `code-session-readers.ts`, `task-access.ts` (`everyReaderSql`), `channels.ts` (`peopleAllIn`,
`onlyReaderOf`), `context.ts`, `context/tools.ts`, `context/items.ts`, `search.ts`, `message-links.ts`; server
`routes/app/memory.ts`; web `MemoryPage.tsx`.

## Consequences

- The worktree and the diff reuse `mission.worktree` and `exec`. The terminal's folder needs a newer runner (protocol
  76); an older one opens the shell in the agent's folder and says so. Claude Code's subagents and the repository's
  skills need a runner that reads `codeSession`; an older one runs the turn as before.
- Protocol 107 is one runner release: the branch from the remote's tip (§3), the work kept on close (§17) and terminals
  counted, listed and ended by group (§4). An older runner keeps the branch from the checkout, removes the worktree
  with what wasn't committed in it (the close menu says so) and counts terminals by agent. "Where you left off" uses
  `exec`, and a session's phones, their consent and phone captures need no newer runner: the server and the apps do
  all of it.
- Apps registered before this need "Check run" ticked on GitHub; until then no check comes back (Settings says so).
- A branch that keeps failing wakes the agent at each push that fails again, within its budgets; no other cap yet.
- Sessions need an agent on a computer with git access to the repository, thinking there with a coding CLI or with
  any model allowed to run code.
- Cursor, Grok Build and the Antigravity CLI run their shells in a sandbox that writes only in the turn's folder and
  temp: in a session that is the worktree, whose git data stays in the checkout beside it, so a commit from their
  own shell may be refused. Their brief says to commit with `run_code` then (the runner's shell, in the worktree),
  where the agent may run code; otherwise the person commits in the terminal. Codex's sandbox takes the agent's whole
  folder, checkout included, and Claude Code and OpenCode have none of their own.
- The conversation is a thread like a task's: the phone app shows it with its own thread screen (§10), so a session
  reached from a notification opens the same way as from Code.
- One agent may have several conversations in a session, and one turn or task of them writes at a time (§15): the
  others read, plan and answer, and a conversation that only read isn't woken when the write frees. Several writing at
  once, in parallel worktrees of one request (child sessions), comes later; so do a lead agent splitting work into child
  worktrees, line comments on the diff sent together, and a diff per turn with undo.
- Allowing a phone for a session lets everyone in the session, now or later, watch it while the session is open, and
  lets that session's agent use it for any of them; the owner's card says so before they answer, on the web and the
  phone app. Control stays personal, and Stop, taking the phone out or closing the session ends it. Any person in a
  session whom its agent answers may add a phone they may use themselves, and it shows to everyone in it (up to 4).
- "Allow once" on a phone no longer lets the requester's agents use the phone's host computer, as `mayUseDevice` used
  to.
- A phone on another computer than the session's can't install what the worktree builds until a session can live
  there (§4, a computer lent for a session); the agent's block says so.
- A capture in a session needs "Write files", as elsewhere; without it the agent says the person doesn't see it.
- Work kept on close (`refs/agentes/sessions/*/saved`) is never pruned: the refs pile up on the computer until a person
  or the agent deletes them with git. They are never pushed.
- Merges on hosts that send no merge event aren't told where the session came from (its opening and closing are);
  nothing polls for them.
- "Everywhere" items saved in a session before §19 stay agent-wide: nothing is backfilled. Background runs never read
  sessions.
- Calling someone into a session who doesn't read the conversation it came from drops that range (§11) for everyone,
  and its agent then reads that conversation only where it is public.
- Later: naming who watches a screen when it is at its cap of viewers (the stream broker runs per server process, so one
  replica's list would be wrong; the computer's line says how many watch), searching the worktree's contents from Files
  (it searches by path, and an open file searches itself), moving a session to a lent computer (§4, decided), the web
  preview opened by its address, views detached into windows of their own, the sessions list for people who aren't in
  them, reopening a closed session, closing a conversation, and the session's phones, conversations and captures on the
  phone app. A language server and a debugger are out.
