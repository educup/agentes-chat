import { expect, test } from "bun:test";
import type { ApprovalEmail } from "../src/index";
import { approvalEmailExtras } from "../src/lib/approval-email";

const email: ApprovalEmail = {
  verb: "forward",
  mailbox: "eu@acme.com",
  provider: "iCloud",
  from: "eu@acme.com",
  to: ["boss@acme.com"],
  cc: [],
  bcc: [],
  subject: "Fwd: Contrato",
  body: "Segue.",
  original: { subject: "Contrato", from: "ana@acme.com" },
  attachments: [{ filename: "contrato.pdf", contentType: "application/pdf", size: 4, sha256: "ab12" }],
  inReplyTo: "<orig@acme.com>",
  references: ["<root@acme.com>", "<orig@acme.com>"],
};

test("the full approval view shows each attachment's type and SHA-256 and the threading headers (twenty-ninth round)", () => {
  const { attachments, headers } = approvalEmailExtras(email, "en", true);
  expect(attachments[0]).toContain("application/pdf");
  expect(attachments[0]).toContain("SHA-256 ab12");
  expect(headers).toEqual([
    { label: "In-Reply-To", value: "<orig@acme.com>" },
    { label: "References", value: "<root@acme.com> <orig@acme.com>" },
  ]);
});

test("a card shows the attachments' names and sizes only", () => {
  const { attachments, headers } = approvalEmailExtras(email, "en", false);
  expect(attachments[0]).not.toContain("ab12");
  expect(attachments[0]).toContain("contrato.pdf");
  expect(headers).toEqual([]);
});
