# 0157. Sharing a file, and the page a refused link shows

- Status: Accepted (built)
- Date: 2026-11-07
- Amends: 0151 §8 (Drive files kept their conversation as their only audience), 0111 (who sees a file)
- Amended by: 0202 (Compartilhar sets a level per row: who sees and who edits, people, roles and agents)
- Code: engine `artifacts.ts` (`FileSharing`, `personCanRead`, `readsWhereItLives`, `runSharedSql`, `canRead`,
  `listArtifacts`, `setFileSharing`, `withPersonFacts` `canShare`, `fileReach`, the `file` search document),
  `task-access.ts` (`fileSharedSql`, `fileSeenSql`), `search.ts` (`fileSearchScopes`, the file hits' check); adapters
  `search.ts` (`visibleFileScopes`); server `routes/app/artifacts.ts` (`PUT …/artifacts/{id}/sharing`),
  `http/error-page.ts`, `app.ts`; tokens `message-links.ts` (`filePath`, `parseFileLink`); client `lib/drive.ts`
  (`isPrivateArtifact`, `onlyItsConversation`, `toggledSharing`), `useSetArtifactSharing`; web
  `components/artifacts/ShareDialog.tsx`, `ArtifactActions.tsx`, `ArtifactViewer.tsx`, `ArtifactCard.tsx`,
  `drive/DriveItems.tsx`, `pages/DrivePage.tsx`, `chat/FileRef.tsx`, `lib/markdown.tsx`;
  phone `features/files/ShareSheet.tsx`, `app/(app)/file-share.tsx`, `features/files/actions.ts`,
  `features/chat/FileRefText.tsx`, `features/links/app-links.ts`; migration `0243_file_sharing.sql`

## Context

A member copied a file's address out of her DM with an agent and sent it to the owner. The address was the API's
(`/api/app/organizations/<org>/artifacts/<id>/file?version=2&format=pdf`): Baixar › PDF downloads through an
`<a download>` that points at it, and the browser's downloads keep that address as the file's source. The owner's
browser showed the API's JSON, "Artifact not found": nobody else reads someone's DM, and "not found" is on purpose,
so it never says a private conversation holds a file. Nothing let her show the file to him, and nothing told either of
them why the link didn't open.

## Decision

### 1. A file's sharing, on top of where it lives

A file still lives in its conversation (`artifacts.channel_id`) and everyone who reads it there keeps seeing it. Its
sharing adds to that (`artifacts.share`, `share_user_ids`, `share_role_ids`):

- `conversation`, the default and every file's state before this: nobody more.
- `people`: the people and roles chosen, and administrators, who always see a list as they do a task's or a page's.
- `everyone`: the whole workspace.

It only widens. A file in the shared Drive or a public channel is the workspace's already, and has nothing to share
(`artifact.sharing_open`). Narrowing a file below its conversation was not asked for and would be a second rule in
every path.

**Who changes it**: whoever reads the file where it lives (`readsWhereItLives`): a DM's participants, a channel's
members and administrators, whoever sees a task for its conversation. Someone it was shared with sees it but doesn't
pass it on (`artifact.sharing_forbidden`), as a viewer in Google Drive. A list holds active members and the
workspace's own roles, never the `everyone` role, at most 200 of each; an empty one is refused
(`artifact.sharing_empty`), and the apps send the conversation alone when the last one is taken out.
Each change is an audit row, `artifact.sharing_changed`, with the mode and the ids, never the title.

**Every path for people** goes through it: `personCanRead` (opening, versions, downloads, exports, restoring),
`listArtifacts` (`fileSharedSql`), the trash list, and search. A file shared with everyone is indexed for the whole
workspace; one shared with people keeps its conversation as its document's scope, so its conversation and the agents
there keep finding it, and the people a list names find it by its own id (`visibleFileScopes`, matched on the
document's `sourceId`), which `searchForUser` passes; a file hit is checked against the file, since its document
follows a change a moment later. An adapter that ignores the field keeps it to its conversation, the safe side.
Someone it was shared with sees where it lives without being told it's theirs: a DM's audience names its sides
(`between`, never "you and …") and a channel's says `outside`, and neither offers a way into the conversation.

**Agents** follow the wiki's rule for what sharing adds (ADR 0023 addendum, `runSharedSql`): a run reaches a shared
file only when the person behind it and everyone who reads its conversation see it, since what it says reaches them
all, and with nobody behind it only a file shared with the whole workspace. Who reads the conversation is
`channelReaderSql` (plus everyone for a public channel), not its members: no person is a member of a task's
conversation, which whoever sees the task reads. Their own reach and what they read for a
person where the file lives stay as they were. An agent's search for a person doesn't get the people-shared scopes.
`fileReach` tells an agent who a file was shared with, and `share_artifact` attaches a workspace-shared file as is.

### 2. Compartilhar

One dialog, Google Drive's shape: the file's name; Quem vê with its three options, changed in place (Desfazer on the
web's toast); who has access (the conversation, the people and roles chosen, or the workspace); Copiar link at the
foot. Opened from the viewer's header beside Baixar, the Drive's file menu, an attachment's menu in a message, and
the phone's file screen (a sheet). While only a private conversation sees the file, the dialog says beside Copiar
link that people outside it won't open the link, with Escolher pessoas right there. Every other Copiar link of a file
follows the same rule (`onlyItsConversation`): it copies at once when everyone it may reach opens it, and opens the
dialog otherwise; Copiar links of several files says when some only open inside their conversation, with
Compartilhar.

### 3. Links

Every link the apps give for a file is the app's (`filePath`, `/org/<org>/drive?artifact=<id>&v=<n>`), which opens
the file in the app (the web's viewer; the phone's file screen through its app links). A download still needs the
API's address, so it stays the download's; opened from outside the app it now shows §4's page. A file's link pasted in
a message, the app's or the API's, shows as a pill with the file's name that opens it in the app, and as Arquivo sem
acesso for who can't open it.

### 4. The page a refused link shows

A request a person's browser navigates to (`Sec-Fetch-Mode: navigate` with a document destination, or no fetch
metadata and an `Accept` that prefers HTML) under `/api/` that the API answers with an error gets an HTML page in place
of the JSON (`errorPages`, after every API route), with the same status: the logo, the sign-in pages' sky, the kit's
type and colors (`@agenteschat/tokens`), light and dark, in the person's saved language, else the landing's cookie,
else the browser's. The JSON's code says the cause, and each cause has one way out:

- not signed in (401): sign in, and the sign-in page comes back to the same link;
- a file not found or out of reach (403, 404, 410 on a file's route): one wording for both, as the API keeps them;
  it may have been deleted or be shared only in a conversation the reader isn't in, ask whoever sent it to share it
  from Compartilhar, and open agentes.chat; any other route: the link isn't available, ask for a new one;
- a version or a format the file doesn't have (`artifact.version_not_found`, `artifact.format_unavailable`, read
  only after the file's check; a version that isn't a whole number is one it doesn't have): say so, and open the
  file in the app (its latest version);
- too many tries (429), and a failure of ours (5xx, with the request's id as the error's code): try again;
- anything else: the link didn't open, ask for a new one.

The page runs no script and loads nothing (its own policy). Programs keep the JSON: the apps' fetches, the phone,
agents and scripts never send a navigation, and a download from the app (an empty destination) doesn't either. Two
answers carry a code of their own now, `artifact.version_not_found` (was `not_found`) and `artifact.format_unavailable`
(was `invalid_request`), with the same status and message. Self-host and Cloud alike.

## What stays as it is

- Narrowing a file, viewer and editor levels, and a notice to the people a file is shared with.
- The download's own address, as §3 says.
- Painéis, tasks and wiki pages keep their audiences (ADR 0135, 0151).

## Amendment (2026-11-17): a file of the Drive itself lives with its maker (§1, §2)

A file made in the Drive itself (no conversation: "Novo" in the Drive, an upload there) was always the whole
workspace's, with nothing to choose. People expect Compartilhar to say who sees it there too, as it does for a
conversation's file. So a Drive file now lives with its maker, the way a conversation's file lives in its
conversation, and its sharing says who else sees it, with the same three modes:

- `conversation`, shown as Só você (Só Ada to someone else who opens the dialog): its maker, and administrators, who
  always see a list and every file of the Drive itself.
- `people`: its maker, the people and roles chosen, and administrators.
- `everyone`: the whole workspace, as before. Every Drive file made so far says so (migration
  `0301_drive_files_shared.sql`), and a new one is made shared with everyone: nothing changes until someone chooses.

**Who changes it**: its maker and administrators (`keepsDriveFile`); anyone else gets `artifact.sharing_forbidden`,
including the people it was shared with. A public channel's file still has nothing to widen (`artifact.sharing_open`).
This narrows only the Drive's own files, which never had a conversation to fall back to; a conversation's file still
only widens.

**Every path follows it**: `personCanRead` and `fileSeenSql` (with `driveKeeperSql`), the Drive's list and counts, the
trash, a file's pill, search (a Drive file not shared with everyone takes its own id as its document's scope, so only
those who read it find it, by `visibleFileScopes`), the file's own conversation (ADR 0199: who reads the file reads
it, so a task or a page made there is limited to its maker, `audienceOfConversation`, `conversationOf`) and the
notifications sent in it. An open live file hears a change of its sharing through the Drive's change event
(`artifacts.changed`, which `setFileSharing` now publishes for every file) and reads its access again, closing for
whoever no longer reads it.

**Agents**: a Drive file not shared with everyone is out of an agent's own reach (`agentReaches`: what it lists and
may change) unless it made it or its run is in the file's own conversation, where a person who reads the file
mentions it (`admitFileAgents`). By id it reads one whose maker (or an administrator) is behind the run, or one shared
by the wiki's rule (`runSharedSql`). `share_artifact` carries a copy into a conversation only when its maker asks,
`fileReach` says who sees it, and a run's message carries only the Drive files shared with everyone (`filesOfRun`).

**Copies and moves**: Duplicate and opening a Drive upload as a live file keep its sharing on the new file, whose maker
is who made the copy, so it reaches nobody more. `shared_drive` (an agent moving a file out of its conversation)
shares it with everyone. A limited task that takes its author's Drive file (ADR 0151) keeps a list it was shared with,
and one shared with everyone becomes its conversation's alone.

**Apps**: the web's dialog and the phone's sheet offer the three choices on a Drive file, the first one named Só você
for its maker; the Drive lists a file not shared with everyone in its private section (`isPrivateArtifact`), and
Copiar link of one only its maker sees opens the dialog (`onlyItsConversation`). The operator's access explanation
says `owner` for a Drive file's maker and `workspace` only for one shared with everyone.

## Amendment (2026-12-10): what an agent finds and brings for its person, and why not when it can't

A consulted agent's files land in the conversation it was consulted from (`peopleSee`), often the person's DM with
another agent. That agent could neither list them nor bring them anywhere, and every refusal read "not found, the id
may be wrong", so it told the person it couldn't see a file the person saw. A search of several words matched them as
one phrase and found nothing, with a note that blamed conversations out of reach.

- **Listing** (`artifactScope`): an agent also lists its own files in the conversations the person behind its run is
  in. A search matches each word (title, text or channel name). An empty list says the words matched nothing, then
  what that person sees elsewhere that matches (`nothingListed`): by id and place when everyone who reads where the
  run's files land sees it too (always so for a file the whole workspace sees: shared with everyone, or in a public
  channel), else only how many, with the way out.
- **Bringing** (`shareArtifact`, so `share_artifact`, `post_message`, `send_dm` and a task's attachments): a file
  already where the run's files land (a room's run, `placeFile`) comes as it is. A copy also comes when the agent reads
  the file and everyone who reads where the copy goes sees it already (`readersSee`): it shows nobody anything new.
  Never on that ground into a public channel, which whoever joins later reads.
- **Refusals** (`agentRefusal`): a file the person behind the run sees is never called missing. The agent hears why
  not here (it lives in a private conversation not everyone here reads, it was shared with that person alone, or it
  is closed to agents) and the way out, never the file's name: Compartilhar with the people here when that person
  may change who sees it (`changesSharing`, the test `setFileSharing` makes), else ask in the DM, or ask whoever shared
  it with them.
  Any other id keeps one text for wrong and out of reach. With nobody behind the run, the text names the fix: share
  it with the whole workspace.
- **Apps**: a private file says who sees it ("Só você e Ada", "Membros de #vendas", a file of the Drive itself "Só
  você e administradores", `whoSees`): after a lock on its
  Drive card or row and on the viewer's line under its name, where a press opens Compartilhar; on the line under its
  name where the list folds its Where column away; in an agent's Files. Privado's meaning is behind its ⓘ. The phone's
  card says it on lines of its own under who made it, its viewers first on their one-line head, and a long press on a
  file offers Compartilhar. A live file's page keeps its
  header's Share as the one way to who sees it.
