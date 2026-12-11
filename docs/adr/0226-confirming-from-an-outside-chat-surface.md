# 0226. Approving from an outside chat surface: the app's own rules, decided on the surface

- Status: Accepted (amended 2026-12-07: the PIN and its page are removed. A surface turn follows the app's approval
  rules and the person decides on the surface itself: the last section, which replaces §1 to §4)
- Date: 2026-11-24
- Extends: ADR 0187 (outside chat surfaces; its §6 refusals and its "Later"), ADR 0015 (approvals)
- Code (as amended): engine `packages/engine/src/surfaces/turn.ts` (`surfaceRefuses`, `surfaceRefusal`, called by the
  tool gateway), `surfaces/approvals.ts` (`decideSurfaceApproval`), `surfaces/approval-offer.ts` (the
  acts with buttons and their texts), `surfaces/deliveries.ts` (a delivery's `approval`, `offeredOnSurface`),
  `approval-wording.ts` (`setApprovalWording`, `approvalTitleIn`), `approvals.ts` (`decideApproval`'s `surface`),
  `push.ts` (an approval's push in the device's language), `context.ts` (the turn's line); server
  `apps/server/src/surface/app.ts` (`POST /approvals/{approvalId}/decision`, the delivery's `approval`),
  `apps/server/src/approval-words.ts` (the apps' title words, set at boot); contract
  `apps/server/test/surface-openapi.json`. Left unused in the database until a later migration drops them:
  `surface_links.pin_hash`, `pin_failures`, `pin_locked_until`, `pin_lockouts` and `surface_page_links` (migrations 0341
  and 0342)

## Context

ADR 0187 §6 refuses, on a surface turn, everything that needs a person's say or that deletes, sends, pays, or changes
roles, budgets or money: what someone types on a chat app proves nothing about who typed it, and a card can't be
answered there. People asked from the chat app are told to open the app, which they mostly don't have open. The
operator's design for the chat service settled the rest: a six-digit PIN, chosen the first time one is needed, typed
in a hidden field and never in the chat; three wrong ones lock it for 15 minutes; a forgotten one is reset by email.
Links to our pages open once within 10 minutes, then stay open for an hour (an agent's screen 30 minutes, control 15),
and end early on an unlink, a password change or lost access. A chat app keeps a sent button forever, so the short
first open is what makes an old message safe. (Since 2026-12-08 the view links of ADR 0187 §12 for a board or a task
open again for 48 hours. This page's confirm links keep their one open.)

The chat app's own native form (where the chat app offers one) waits on the chat app's business verification. A page
of ours works with any chat app on the day the bridge is on, and stays as the fallback once a native form exists.

## Decision (as first built; replaced by the amendment at the end)

§1 to §4 are kept as the record of what was built on 2026-11-24. None of it is in the code anymore.

### 1. What a surface turn confirms instead of refusing
`surfaceGate` replaces `surfaceRefusal`. On the right hand's own surface turn (the run's latest person message came
through the bridge), a call of class `approval`, `sends_deletes_pays` or `roles_budgets_money` becomes an approval
request instead of a refusal:
- An act that would run without asking anyone in the app (its level, "Aprovar sempre", an allowed merge repository,
  a routine's own job) asks the person behind the turn alone: `approvers` names them, `requesterDecides` and
  `required` true, so neither an admin nor someone covering them decides it in the app in their place. The PIN stands
  in for the person's own say, never for someone else's: no rule or level skips it.
- An act that asks someone anyway asks them as usual; the person decides it only if the app's rule lets them.
Cards and blocks, and routines that post elsewhere or act for another agent, stay refused. An agent the right hand
asked or told is still refused (no person stands behind its turn). The turn's "# Where you are" line tells the model
to call the tool and say in one line that the person confirms it on the page.

### 2. A page link
`surface_page_links` (`org_id`, `link_id` cascading with the surface link, `user_id`, `kind`, `target_id`,
`token_hash`, `browser_hash`, `created_at`, `opened_at`). The token is 32 random bytes, kept only as its SHA-256.
- Minted when a delivery is listed: the card of an approval the person decides now (`card.kind = "approval"`)
  carries `PUBLIC_URL/surface-page?token=…` instead of the app's link to the message. Other cards, and an approval
  that waits on someone else, keep the app's link. A
  delivery listed twice carries two links; each opens in one browser only.
- The page posts its token (`POST /api/app/surface-page/open`); a GET of the page opens nothing, so a chat app's
  link preview, which only fetches, spends nothing. The first open must come within 10 minutes of minting
  (`PAGE_FIRST_OPEN_MS`). It sets an HttpOnly, SameSite=Strict cookie scoped to `/api/app/surface-page` holding a
  random secret, whose hash is `browser_hash`; from then on only that browser reopens it
  (`surface.page_elsewhere`), until its kind's time from the first open runs out (`PAGE_OPEN_MS`: `confirm` 60
  minutes, `screen` 30, `control` 15; `surface.page_gone`).
- It ends early with the surface link (an unlink from either side, the emailed undo, a new password, "This wasn't
  me", a block, a deleted account: they all delete the link, and the page row cascades), when the person leaves the
  workspace, and when they can no longer see what it shows (`getApproval`'s visibility). Rows are pruned after a day.
- 30 calls per 10 minutes per IP address on the page's routes.

### 3. The PIN
Six digits, on the surface link (`pin_hash`, Bun's argon2id; `pin_failures`; `pin_locked_until`; `pin_lockouts`),
never in the chat, the logs or the service. Kept when the same sender moves to another workspace; a new sender or a
new link starts without one, so a new password (which ends the link) clears it too.
- Only a context that proves who the person is chooses a PIN, the first one and any one after "Forgot your PIN?"
  (`setSurfacePin`). A page link never does: whoever holds the chat, a forwarded message or the bridge's token can open
  one. The trusted contexts:
  - the person's signed-in session: Settings › Notifications in the web and desktop app, or Notificações on the phone
    (`PUT /me/surface-links/{id}/pin`, 10 an account per 10 minutes), or the page itself when the browser that opened
    it is signed in as the same person (`pin.canChoose`; approving there takes the PIN typed twice and keeps it);
  - a link emailed to the person's verified address (`surface_pin_reset`, from "Email me a link" or "Forgot your
    PIN?" on the page): `/email-undo?kind=surface-pin&token=` chooses the PIN, typed twice, once, within an hour,
    replacing any PIN and clearing its lock. Only that page's button spends the link (mail scanners open links), and a
    PIN of the wrong shape spends nothing. An address never verified gets no link (`surface.email_unverified`), and
    the link stops choosing once the account's address changes or stops being verified.
    3 emails an hour per IP address, and 3 an hour for the person whatever the address; 10 tries per 10 minutes per
    IP address on `/surface-pin`. Offered only where the server sends email (`pin.resetByEmail`).
- `confirm` page with a PIN: approving takes it. With none, and nobody signed in as the person there, the page says
  "Set your PIN first" with the way out (choose it in the app, which `/org/{orgId}/settings/notifications?pin=1`
  opens, or get the email) and reads itself again when the person comes back; approving answers
  `surface.pin_unset` and the approval waits in the app as before. Refusing takes no PIN. Who may decide is
  `decideApproval`'s rule, unchanged. `checkPin`, which the chat app's native form will use too, never sets a PIN.
- Three wrong ones in a row lock approving (`surface.pin_locked` with `until`), longer each time since the last right
  PIN: 15 minutes, then an hour, then a day for each further lock (`PIN_LOCKS_MS`). A lock that ended more than a day
  ago starts the count over, and so do a right PIN and a new one. Each lock emails the person (`surface_pin_locked`):
  for how long, and the way out if it wasn't them (unlink in the notification settings). Only a verified address
  gets it: an account can take anyone's address unconfirmed, and lock its own PIN at will. Each try is counted before
  its hash is checked, so tries sent at once never get past three.

### 4. Not built here
- The `screen` and `control` pages: their lifetimes are set (§2), and a control link will open only after the PIN, but
  showing an agent's live screen outside a signed-in session needs the screen stream to accept a page link instead
  of a session. Until then those links aren't minted and the app's own link stays.
- The chat app's native form for the PIN, which waits on its business verification. It will post to the same
  check (`checkPin`) through the bridge.
- Billing and payment links: paying stays by email, never through a page link from the chat.

## Consequences (of the first decision; see the amendment for today's)

- A person on the chat app can now delete, send, change roles and settings, merge or deploy through the right hand
  after typing their PIN on a page of ours, where before they had to open the app.
- A stolen bridge token still can't decide anything once the person has a PIN: it sees page links, but the PIN is
  never sent through it. A person who forwards a fresh page link lets the first browser to open it see the request;
  approving there still takes the PIN. A PIN is never chosen from a page link alone (no trust on first use): before
  one exists, the page only points to the signed-in app or the email to the verified address, so someone holding the
  phone, a forwarded link or the bridge's token can't choose it. Forgetting the PIN never reopens that gap: the
  emailed link chooses the new one itself.
- Guessing is slow and loud: three tries, then locks that grow to a day, and the person hears of each one by email.
- Self-hosters with a bridge get the same pages; nothing changes without `SURFACE_BRIDGE_TOKEN`.

## Amended 2026-12-07: no PIN and no page. A surface turn follows the app's rules

In use, asking the assistant from the chat app to message a teammate, which the app does at once, came back as an
approval request with a link to a page asking for a PIN, every time. A link opened a second time said it had been
opened on another device. The page and the PIN cost more than they protected: a second secret to choose, remember and
reset, typed on a page of ours, for acts the workspace's own rules already let the person do. The link to the chat
app is itself the proof of who writes.

The decision:

1. **A surface turn follows the app's approval rules.** Nothing asks because of where the message came from. The
   tool gateway no longer turns a call into an approval on a surface turn: what would run at once in the app (the
   agent's level, "Aprovar sempre", an allowed repository, a routine's own job) runs at once, and what asks someone
   asks them, by the same code. An approvals level of "never ask" asks nothing here either. Routines that post
   elsewhere, work that runs apart from the turn, and what an agent the right hand asked or told does are no longer
   refused: they follow the app's rules too.
2. **Only cards stay refused**, because a surface can't carry them: `show_block`, `start_poll`, `ask_choices` and the
   tools that put a card with its own buttons or fields in the conversation (`surfaceRefuses`). The agent reads:
   "<surface> can't show this card. Say it in words instead, or tell <person> in one line that it is done in the
   agentes.chat app. Don't try another way." An agent asked or told by a surface turn shows none either, since the
   right hand passes on what it says in words.
3. **A few acts are decided on the surface, each with a text of its own. Every other is decided in the app.** The
   delivery of an approval's card carries `approval { id, title }` only for the acts below, each told by its exact
   tool and the kind of connection it belongs to, never by a name a connector or an argument chooses
   (`surfaceApprovalText`):

   | Act | What the text says |
   |---|---|
   | A new email from a mailbox of the workspace | From, every recipient (copies and hidden copies too), each address in the lowercase it is sent with, subject, text |
   | GitHub's `merge_pull_request` | repository and number, method, commit title and message |
   | `delete_branches` on GitHub | repository, every branch |
   | `vault_delete` of a login or key | the item's name, with its key name, site or username, when the person sees that item |

   No reader of arguments in general decides this, because none can tell a value that says what will happen from an
   id that only points at it (a stored draft, a message, a customer). Code and commands (`run_code`, `start_task`) are
   not on the list: they can call a script their text doesn't show. What leaves one of the listed acts to the app:
   - a contact in the Vault, which has only its name to show, and an item that reads the same as another one the person
     sees there (case, spaces and hidden characters aside);
   - an argument its text doesn't know, or one of the wrong kind; an email whose preview can't be read back or that
     answers another; an act approved ahead of its time;
   - a line break in any value but the last. Only an email's text takes several lines, and it always comes last, under
     its own label, so nothing in it can pass for a field or push one out of sight;
   - more than two line breaks in a row or more than 16 spaces in a row in that last value, more than two spaces in a
     row or any space but the plain one in the others, and more than `SURFACE_APPROVAL_LINES` (20) lines in all, since a
     chat app folds a tall message;
   - a control, zero-width, direction or blank-looking character anywhere, a tab and an emoji built with a joiner or a
     variation selector among them, and a combining mark that is no accent of a letter (so text in a script that needs
     them, such as Thai or Hindi, goes to the app);
   - anything but ASCII in an address or a branch, where a letter that looks like another reaches something else, and a
     letter written right to left in any value but an email's text;
   - a text longer than `SURFACE_APPROVAL_MAX` (900 characters, under what a chat app shows above two buttons).

   A value given with nothing in it is said in words ("(empty)"). The approval must also be the person's to decide now
   (`getApproval`'s `canDecide`, the app's rule) and the only request waiting on its card (the run waits for every one
   of them, so a tap would answer one and leave the rest unseen). Otherwise the card goes out with its link into the
   app, like any card. The service shows the title whole with two buttons, approve and refuse. The tap is
   `POST /api/surface/v1/approvals/{approvalId}/decision { externalId, decision }`, behind what a message is behind: the
   bridge token, the sender's active link and the account's leave to use the surface. `decideSurfaceApproval` takes
   only an approval whose card was listed with buttons in a delivery to that very link, sent or not yet reported
   (`offeredOnSurface`), and whose offer, made anew at that moment, says the same. A hash of what it first said is kept
   on the card's message (`meta.surfaceOffer`), with the Vault item's version in it (`updated_at`, `secret_version`), so
   an item renamed or changed in any way since leaves the request to the app. It
   calls `decideApproval` as that person, in the approval's own workspace (the link may answer in another by then): the
   same rule of who decides, the same record, with `surface` in the audit's details. It answers `approved`,
   `refused`, `already_decided` (a second tap, or another approver was first) or `expired` (it ran out or was
   withdrawn). An id that names nothing, an approval that isn't the sender's to decide and one not offered to them with
   buttons get one answer, 404
   `surface.approval_gone`, whatever its state, and so does one whose workspace takes no change (suspended, or
   being deleted: `requireChangePermission`, the check the app's own routes make before a decision). An approval
   that waits on someone else is delivered without `approval`: its card opens in the app, for them. A sender linked to
   several accounts (ADR 0187 §10) decides as the one account that may: the request is tried as each, with that
   account's own rights, and never as one through another's.
4. **Every line of it is in the person's language.** The card's stored body is the server's line in English around
   the tool's own title, which the apps never show: they word the card themselves. A delivery now carries that line
   in the person's language (`chat.body.approval_request`) with the title the apps' cards show, by the same code:
   the apps' words live with the apps, so the server process hands them to the engine at boot
   (`setApprovalWording`, `apps/server/src/approval-words.ts`). The push for an approval uses the same title in each
   device's language, where before only an English device read what was asked and every other one read a generic
   line. The app's own message to a person of the workspace (`send_dm`) is no longer worded or rated as a send
   outside the company, in the apps, in the push and in the approval's stored `highRisk`: someone covering the
   person decides it without the cover's high-risk switch, as they do a `post_message`.
5. **Removed.** The PIN (choosing it in Settings on the web and the phone, on the page, by an emailed link; its
   tries and locks; the `surface_pin_reset` and `surface_pin_locked` emails), the page (`/surface-page`, its token,
   its cookie, `surface_page_links`' use, the `/surface-page/*` and `/surface-pin` routes,
   `PUT /me/surface-links/{id}/pin`), `pinSet` on a link, and every string about either in all 14 languages. The four
   `pin_*` columns of `surface_links` and the table `surface_page_links` stay, unused, until a release later: a deploy
   migrates while the previous version still serves and reads them (`scripts/check-migrations.ts`). The `screen` and
   `control` pages of §4 were never built and are not planned on this base.

What still protects an account when someone else holds the person's chat app: the surface's own identity check,
which ends the link when the sender's identity changes there (ADR 0187 §2), unlinking from the app or by the emailed
undo, and the workspace's approval rules themselves, which the surface neither loosens nor tightens.

Consequences of the amendment:

- The link is the proof of who writes. Whoever holds the linked chat app acts as the person through the right hand,
  within what the workspace lets that person do, and decides the few approvals of §3 that person may decide. Before, the PIN
  stood between them and the classes of §1.
- A stolen bridge token can approve or refuse an approval a linked person was sent with buttons, once it knows the approval's
  id, which it learns only from a delivery. Before, it could see the page's link and not the PIN.
- A person on a version of the phone app from before this still sees its PIN row until they update. Saving there
  fails, since the route is gone.
- A PIN email queued before the deploy is no longer rendered: its job ends without sending. A link from one already
  sent opens the plain undo page, which does nothing with it.
