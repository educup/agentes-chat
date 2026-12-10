import type { ApprovalEmail } from "../api/types";
import { formatBytes } from "./files";

/**
 * What an approval's email sends besides its people, subject and text (ADR 0283 R8, twenty-ninth round): each
 * attachment with its type, size and SHA-256, and a reply's threading headers, as they will go. `full`: the whole
 * approval view shows every one of these; a card shows the attachments' names and sizes only.
 */
export function approvalEmailExtras(email: ApprovalEmail, locale: string, full: boolean) {
  const attachments = (email.attachments ?? []).map((a) =>
    full
      ? [a.filename, a.contentType, formatBytes(locale, a.size), `SHA-256 ${a.sha256}`].filter(Boolean).join(" · ")
      : `${a.filename} (${formatBytes(locale, a.size)})`,
  );
  // Header names as they go on the wire: not words to translate.
  const headers: { label: string; value: string }[] = full
    ? [
        ...(email.inReplyTo ? [{ label: "In-Reply-To", value: email.inReplyTo }] : []),
        ...(email.references?.length ? [{ label: "References", value: email.references.join(" ") }] : []),
      ]
    : [];
  return { attachments, headers };
}
