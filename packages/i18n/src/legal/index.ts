/**
 * Terms of Use and Privacy Policy, in English (the version that prevails) and the languages that translated them.
 * The landing page keeps a copy of this folder (`src/i18n/legal`); change both together.
 */
import { type AppLocale, resolveLocale } from "../locale";
import { legalEs } from "./es";
import { privacyEn } from "./privacy.en";
import { termsEn } from "./terms.en";
import type { LegalDocument, LegalKind } from "./types";

export type { LegalBlock, LegalDocument, LegalKind, LegalSection } from "./types";

const BY_LOCALE = {
  en: { terms: termsEn, privacy: privacyEn },
  es: legalEs,
} as Record<AppLocale, Partial<Record<LegalKind, LegalDocument>>>;

/** Each page in every language that has it (English always). */
export const legalDocuments = {
  terms: Object.fromEntries(
    Object.entries(BY_LOCALE).flatMap(([code, docs]) => (docs.terms ? [[code, docs.terms]] : [])),
  ) as Partial<Record<AppLocale, LegalDocument>> & Record<"en" | "pt-BR", LegalDocument>,
  privacy: Object.fromEntries(
    Object.entries(BY_LOCALE).flatMap(([code, docs]) => (docs.privacy ? [[code, docs.privacy]] : [])),
  ) as Partial<Record<AppLocale, LegalDocument>> & Record<"en" | "pt-BR", LegalDocument>,
};

export function addLegalDocuments(documents: Partial<typeof BY_LOCALE>) {
  for (const [code, docs] of Object.entries(documents)) {
    for (const kind of ["terms", "privacy"] as const) {
      const page = docs[kind];
      if (page) legalDocuments[kind][code as AppLocale] = page;
    }
  }
}

/** The page in `locale`, or in English where that language has none. */
export function legalDocument(kind: LegalKind, locale: string): LegalDocument {
  return legalDocuments[kind][resolveLocale(locale)] ?? legalDocuments[kind].en;
}

/** A piece of inline legal text: plain, `**bold**`, or a link (email or https). */
export type LegalInline = { kind: "text" | "bold"; text: string } | { kind: "link"; text: string; href: string };

const LINKS = /([\w.+-]+@[\w-]+(?:\.[\w-]+)+|https:\/\/[^\s)]+[^\s).,;])/g;

/** Splits a line into text, bold and links, for any renderer (React in the apps, HTML at build time). */
export function legalInline(line: string): LegalInline[] {
  const out: LegalInline[] = [];
  line.split("**").forEach((part, i) => {
    if (!part) return;
    if (i % 2 === 1) {
      out.push({ kind: "bold", text: part });
      return;
    }
    let last = 0;
    for (const m of part.matchAll(LINKS)) {
      const at = m.index ?? 0;
      if (at > last) out.push({ kind: "text", text: part.slice(last, at) });
      const text = m[0];
      out.push({ kind: "link", text, href: text.startsWith("https://") ? text : `mailto:${text}` });
      last = at + text.length;
    }
    if (last < part.length) out.push({ kind: "text", text: part.slice(last) });
  });
  return out;
}
