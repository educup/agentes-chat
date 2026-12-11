import { DOCS_SITE, docsUrl } from "@agenteschat/i18n/docs";
import { HELP, HELP_PAGES, type HelpBlock, type HelpDocument, type HelpSlug } from "@agenteschat/i18n/help";
import { type AppLocale, resolveLocale } from "@agenteschat/i18n/locale";
import { placeName } from "./places";
import { lineLocale } from "./requester";
import type { ToolDefinition, ToolSource } from "./tools/types";

type Edition = Exclude<(typeof HELP_PAGES)[HelpSlug], "both">;

/** At most this many sections per answer: enough to answer, little enough to stay cheap. */
const MAX_SECTIONS = 3;

const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length > 1);

const blockText = (b: HelpBlock) =>
  typeof b === "string" ? b : "list" in b ? b.list.map((l) => `- ${l}`).join("\n") : `\`\`\`\n${b.code}\n\`\`\``;

/** The pages' links between themselves, made public addresses an agent can hand a person. */
const publicLinks = (text: string, locale: AppLocale) =>
  text
    .replace(
      /\]\(\/help\/([a-z-]+)(?:#([\w-]+))?\)/g,
      (_, slug: string, id?: string) => `](${docsUrl(locale, slug, id)})`,
    )
    .replace(/\]\((\/[^)\s]*)\)/g, (_, path: string) => `](${DOCS_SITE}${path})`);

interface Hit {
  slug: HelpSlug;
  locale: AppLocale;
  doc: HelpDocument;
  section: HelpDocument["sections"][number];
  score: number;
}

/**
 * The help pages' best sections for `query`, in `locale` with English beside it (an agent may ask in either), each
 * with its public link. `page` keeps the search to one page. Only the pages `edition` reads: a Cloud agent never answers
 * from the self-host install, nor a self-hosted one from the Cloud's managed computer.
 * ponytail: a naive word match (prefix, rarer words weigh more, a heading's twice); the hybrid search in
 * `search.ts` over the pages if agents miss sections that are there.
 */
export function productHelp(query: string, locale: AppLocale, edition: Edition, page?: string): string {
  locale = resolveLocale(locale);
  const wanted = [...new Set(wordsOf(query))];
  const all = (Object.keys(HELP_PAGES) as HelpSlug[]).filter(
    (s) => HELP_PAGES[s] === "both" || HELP_PAGES[s] === edition,
  );
  const slugs = all.includes(page as HelpSlug) ? [page as HelpSlug] : all;
  const sections = (locale === "en" ? ["en" as const] : [locale, "en" as const]).flatMap((at) =>
    slugs.flatMap((slug) => {
      const doc = HELP[at]?.[slug];
      return (doc?.sections ?? []).map((section) => ({
        slug,
        locale: at,
        doc,
        section,
        heading: wordsOf(`${doc?.title} ${section.heading}`),
        body: wordsOf(section.blocks.map(blockText).join(" ")),
      }));
    }),
  );
  const has = (words: string[], w: string) => words.some((x) => x.startsWith(w));
  // A word few sections hold says more about which one is meant ("VPS" more than "agent").
  const weight = new Map(
    wanted.map((w) => {
      const holding = sections.filter((s) => has(s.heading, w) || has(s.body, w)).length;
      return [w, 1 + Math.log((sections.length + 1) / (holding + 1))];
    }),
  );
  const best = new Map<string, Hit>();
  for (const { heading, body, ...hit } of sections) {
    const score = wanted.reduce(
      (sum, w) => sum + (weight.get(w) ?? 0) * (has(heading, w) ? 2 : has(body, w) ? 1 : 0),
      0,
    );
    const key = `${hit.slug}#${hit.section.id}`;
    // The person's language comes first, so it wins a tie with English.
    if (score > 0 && score > (best.get(key)?.score ?? 0))
      best.set(key, { ...hit, doc: hit.doc as HelpDocument, score });
  }
  const hits = [...best.values()].sort((a, b) => b.score - a.score).slice(0, MAX_SECTIONS);
  if (!hits.length) {
    const pages = all.map((slug) => `${slug} (${HELP.en[slug]?.title})`);
    return `Nothing in the help pages matches that. Try other words, or one page with \`page\`: ${pages.join(", ")}. If it isn't there, say you're not sure rather than guess.`;
  }
  return hits
    .map(({ slug, locale: at, doc, section }) =>
      [
        `## ${doc.title} › ${section.heading}`,
        `Link: ${docsUrl(at, slug, section.id)}`,
        publicLinks(section.blocks.map(blockText).join("\n\n"), at),
      ].join("\n"),
    )
    .join("\n\n");
}

const EDITION_WORDS = {
  both: "agentes.chat Cloud and self-hosted servers",
  cloud: "agentes.chat Cloud only",
  selfhost: "self-hosted servers only",
} as const;

/** Every English help page whole, as Markdown with public links, each with the edition it speaks to. */
export const helpPagesMarkdown = () =>
  (Object.keys(HELP_PAGES) as HelpSlug[])
    .map((slug) => {
      const doc = HELP.en[slug] as HelpDocument;
      return [
        `## ${doc.title}`,
        `For: ${EDITION_WORDS[HELP_PAGES[slug]]}. Link: ${docsUrl("en", slug)}`,
        doc.summary,
        ...doc.sections.map((s) => `### ${s.heading}\n\n${publicLinks(s.blocks.map(blockText).join("\n\n"), "en")}`),
      ].join("\n\n");
    })
    .join("\n\n");

/**
 * The line "What you can do" gives every agent with `product_help`, the right hand included. The help pages are where
 * product facts live: a prompt points at them instead of copying them.
 */
export const productHelpGuidance = (openPage: boolean) =>
  `- Asked about agentes.chat itself (where a setting is, what a feature does, whether something is possible): answer from \`product_help\` and link its page${openPage ? ", or open the screen with `offer_open_page`" : ""}. If it isn't there, say you're not sure rather than guess. A computer, a server or a VPS is connected under ${placeName("devices")}.`;

/**
 * `product_help`: how agentes.chat itself works, from the help pages the server ships with. No scope, like the web
 * tools: the pages are public, and every agent, on every brain, should answer questions about the app it works in.
 */
export function createProductHelpToolSource(edition: Edition): ToolSource {
  const tools: ToolDefinition[] = [
    {
      name: "product_help",
      description:
        "Look up how agentes.chat itself works in its help pages: where a setting is, what a feature does, whether something is possible. Returns the best 2 or 3 sections with their public links. Query with the words a person would use, in their language or in English.",
      scope: "",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string", minLength: 2, maxLength: 300 },
          page: { type: "string", description: "One page's slug, to search only it." },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async execute(input, ctx) {
        const locale = await lineLocale(ctx.db, ctx.orgId, null, ctx.runId);
        return {
          content: productHelp(
            String(input.query ?? ""),
            locale,
            edition,
            typeof input.page === "string" ? input.page : undefined,
          ),
        };
      },
    },
  ];
  return { name: "product-help", tools: async () => tools };
}
