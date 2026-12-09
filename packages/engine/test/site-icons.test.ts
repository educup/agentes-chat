import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { siteDomain } from "@agenteschat/adapters";
import { eq, schema } from "@agenteschat/db";
import { createSiteIcons, SITE_ICON_LIMITS } from "../src";
import { declaredIcons } from "../src/site-icon-find";
import { KNOWN_SITES } from "../src/site-icon-known";
import { rgbaPng, SITE_ICON_MAX_BYTES, siteIconPicture } from "../src/site-icon-picture";
import { type Fixture, setup } from "./fixtures";

// ADR 0278 §9: websites' icons, from the site itself, by its registrable domain alone.

let f: Fixture;
beforeAll(async () => {
  f = await setup();
});
afterAll(async () => {
  await f.close();
});
// One table for every workspace: each test starts with it empty.
beforeEach(async () => {
  await f.db.delete(schema.siteIcons);
});

const DAY = 24 * 3600_000;
const square = (side: number, rgba = [200, 30, 30, 255]) =>
  rgbaPng(
    Uint8Array.from({ length: side * side * 4 }, (_, i) => rgba[i % 4] as number),
    side,
    side,
  );
const png = (side = 48) => new Response(square(side) as Uint8Array<ArrayBuffer>, { headers: { etag: '"v1"' } });
const page = (head: string) =>
  new Response(`<html><head>${head}</head><body></body></html>`, { headers: { "content-type": "text/html" } });
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64"><script>alert(1)</script><rect width="64" height="64"/></svg>`;

/** Icons over a fake web (an answer per address, 404 otherwise) with a clock a test moves. */
function iconsOver(pages: Record<string, (init?: RequestInit) => Response | Promise<Response>>) {
  const asked: string[] = [];
  const clock = { at: Date.parse("2026-12-01T12:00:00Z") };
  const icons = createSiteIcons({
    db: f.db,
    now: () => clock.at,
    random: () => 0.5,
    resolveHost: async (host) =>
      host === "inside.example.net" || host.endsWith(".inside.example.net") ? ["10.1.2.3"] : ["93.184.216.34"],
    http: (async (url: string, init?: RequestInit) => {
      asked.push(url);
      return (await pages[url]?.(init)) ?? new Response("not here", { status: 404 });
    }) as unknown as typeof fetch,
  });
  /** Named, and every look it started over. */
  const name = async (...hosts: string[]) => {
    await icons.name(hosts);
    while (await f.db.$count(schema.siteIcons, eq(schema.siteIcons.dueAt, new Date(clock.at + 2 * 60_000))))
      await Bun.sleep(5);
    await icons.runDue();
  };
  return { icons, asked, clock, name };
}

const rowOf = async (domain: string) =>
  (await f.db.select().from(schema.siteIcons).where(eq(schema.siteIcons.domain, domain)))[0];

test("a host's site is its registrable domain; addresses, inner names and suffixes are none", () => {
  const sites = {
    "x.com": "x.com",
    "WWW.X.com": "x.com",
    "a.b.docs.example.com": "example.com",
    "shop.example.com.br": "example.com.br",
    // One person's site under a shared suffix is its own.
    "a.someone.github.io": "someone.github.io",
    "xn--bcher-kva.com": "xn--bcher-kva.com",
  };
  for (const [host, site] of Object.entries(sites)) expect([host, siteDomain(host)]).toEqual([host, site]);
  const none =
    "10.0.0.1 2130706433 0x7f.1 [::1] ::1 localhost intranet printer.local db.internal nas.lan metadata.google.internal 1.0.0.127.in-addr.arpa a.onion com com.br github.io x.com:8443 x.com/a user@x.com x..com .x.com a_b.com bücher.com";
  for (const host of ["", ...none.split(" ")]) expect([host, siteDomain(host)]).toEqual([host, null]);
  for (const site of KNOWN_SITES) expect([site, siteDomain(site)]).toEqual([site, site]);
});

test("disabled lookups skip new domains and old rows due for a refresh", async () => {
  const asked: string[] = [];
  const icons = createSiteIcons({
    db: f.db,
    fetchIcons: false,
    http: (async (url: string) => {
      asked.push(url);
      return new Response(null, { status: 404 });
    }) as unknown as typeof fetch,
  });
  await f.db.insert(schema.siteIcons).values({ domain: "github.com", dueAt: new Date(0) });
  await icons.name(["example.com"]);
  await icons.runDue();
  expect(icons.wellKnown("github.com")).toBe(false);
  expect(await rowOf("example.com")).toBeUndefined();
  expect(asked).toEqual([]);
});

describe("finding an icon", () => {
  test("asks only the site's own domain, whatever host was named, and the file its page names", async () => {
    const { icons, asked, name } = iconsOver({
      "https://example.com/": () =>
        page(`<link rel="icon" href="/dark.png" media="(prefers-color-scheme: dark)" sizes="64x64">
          <link rel="icon" type="image/svg+xml" href="/icon.svg"><link rel="icon" href="/16.png" sizes="16x16">
          <!-- <link rel="icon" href="/old.png" sizes="64x64"> --><link rel="icon" href="//cdn.example.org/64.png" sizes="64x64">`),
      "https://cdn.example.org/64.png": () => png(64),
    });
    await name("my-secret-words.deep.example.com", "example.com");
    expect(asked).toEqual(["https://example.com/", "https://cdn.example.org/64.png"]);
    const icon = await icons.icon("example.com");
    if (typeof icon === "string") throw new Error(icon);
    expect(Buffer.from(icon.image).toString("latin1", 8, 12)).toBe("WEBP");
    expect(icon.image.byteLength).toBeLessThan(SITE_ICON_MAX_BYTES);
  });

  test("no page: its /favicon.ico; a private address or an inner name is never asked", async () => {
    const { icons, asked, name } = iconsOver({ "https://shop.example.net/favicon.ico": () => png() });
    await name("10.0.0.1", "localhost", "printer.local", "db.internal");
    expect(asked).toEqual([]);
    // example.net's own name is public here; its icon's file points inside.
    const leads = iconsOver({
      "https://example.net/": () => page(`<link rel="icon" href="https://inside.example.net/i.png">`),
      "https://example.net/favicon.ico": () =>
        new Response(null, { status: 302, headers: { location: "https://a.inside.example.net/" } }),
    });
    await leads.name("example.net");
    expect(leads.asked.filter((u) => u.includes("inside"))).toEqual([]);
    expect(await leads.icons.icon("example.net")).toBe("none");
    expect(await icons.icon("shop.example.net")).toBe("unknown");
  });

  test("an SVG is never read, by its name, its type or its bytes", async () => {
    const base = new URL("https://example.com/");
    expect(declaredIcons(`<link rel=icon href=/a.svg><link rel=icon type="image/svg+xml" href=/b>`, base)).toEqual([]);
    expect(await siteIconPicture(Buffer.from(SVG))).toBeNull();
    const { icons, name } = iconsOver({
      "https://example.org/": () => page(`<link rel="icon" href="/icon.png">`),
      "https://example.org/icon.png": () => new Response(SVG, { headers: { "content-type": "image/png" } }),
      "https://example.org/favicon.ico": () => new Response(SVG),
    });
    await name("example.org");
    expect(await icons.icon("example.org")).toBe("none");
  });

  test("a well-known site that turns us away comes from the icon service; any other site's name never goes there", async () => {
    const service = "https://icons.duckduckgo.com/ip3/x.com.ico";
    const { icons, asked, name } = iconsOver({ [service]: () => png(32) });
    await name("x.com", "unheard-of.example.com.br");
    expect(typeof (await icons.icon("x.com"))).toBe("object");
    expect(asked.filter((u) => u.includes("duckduckgo"))).toEqual([service]);
  });
});

describe("pictures", () => {
  /** An ICO of one 2-color 16×16 bitmap: its left half red, the right one hidden by the mask. */
  const ico = () => {
    const dib = Buffer.alloc(40 + 8 + 16 * 4 + 16 * 4);
    dib.writeUInt32LE(40, 0);
    dib.writeInt32LE(16, 4);
    dib.writeInt32LE(32, 8);
    dib.writeUInt16LE(1, 12);
    dib.writeUInt16LE(1, 14);
    dib.set([0, 0, 255, 0], 44);
    for (let y = 0; y < 16; y++) {
      dib.set([0xff, 0xff], 48 + y * 4);
      dib.set([0x00, 0xff], 48 + 64 + y * 4);
    }
    const head = Buffer.alloc(22);
    head.set([0, 0, 1, 0, 1, 0, 16, 16]);
    head.writeUInt32LE(dib.length, 14);
    head.writeUInt32LE(22, 18);
    return Buffer.concat([head, dib]);
  };

  test("an ICO's bitmap keeps its colors and its mask; a broken or huge one is no icon", async () => {
    const drawn = await siteIconPicture(ico());
    expect(drawn?.side).toBe(16);
    const want = rgbaPng(
      Uint8Array.from({ length: 16 * 16 * 4 }, (_, i) => {
        const left = ((i >> 2) & 15) < 8;
        return [255, 0, 0, left ? 255 : 0][i & 3] as number;
      }),
      16,
      16,
    );
    expect(drawn?.image).toEqual((await siteIconPicture(want))?.image as Uint8Array);
    for (const cut of [30, 60, 70]) expect(await siteIconPicture(ico().subarray(0, cut))).toBeNull();
    expect(await siteIconPicture(square(1))).toBeNull();
    expect(await siteIconPicture(Buffer.from("<html>not found</html>"))).toBeNull();
    const bomb = Buffer.from(square(16));
    bomb.writeUInt32BE(60_000, 16);
    bomb.writeUInt32BE(60_000, 20);
    expect(await siteIconPicture(bomb)).toBeNull();
  });
});

describe("kept", () => {
  test("views read memory; a day later one conditional request; the old icon stays when the site fails", async () => {
    const site = "https://kept.com/";
    let up = true;
    const sent: (string | null)[] = [];
    const { icons, asked, clock, name } = iconsOver({
      [site]: () => (up ? page(`<link rel="icon" href="/i.png" sizes="48x48">`) : new Response("", { status: 500 })),
      "https://kept.com/i.png": (init) => {
        const tag = new Headers(init?.headers).get("if-none-match");
        sent.push(tag);
        if (!up) return new Response("", { status: 500 });
        return tag ? new Response(null, { status: 304 }) : png();
      },
    });
    await name("kept.com");
    expect(asked).toHaveLength(2);
    const first = await icons.icon("kept.com");
    expect(await icons.icon("kept.com")).toBe(first);
    // Named again and again the same day: nothing is asked.
    for (let i = 0; i < 3; i++) await name("www.kept.com");
    expect(asked).toHaveLength(2);

    clock.at += 1.1 * DAY;
    await icons.runDue();
    expect(sent).toEqual([null, '"v1"']);
    expect(asked).toHaveLength(3);

    up = false;
    clock.at += 1.1 * DAY;
    await icons.runDue();
    expect(await icons.icon("kept.com")).toEqual(first);
    expect((await rowOf("kept.com"))?.misses).toBe(1);
  });

  test("a miss waits a day, then longer each time, a month at most", async () => {
    const { icons, asked, clock, name } = iconsOver({});
    await name("empty.com");
    expect(await icons.icon("empty.com")).toBe("none");
    const waits: number[] = [];
    for (let i = 0; i < 4; i++) {
      const due = (await rowOf("empty.com"))?.dueAt?.getTime() ?? 0;
      waits.push(Math.round((due - clock.at) / DAY));
      clock.at = due;
      const before = asked.length;
      await icons.runDue();
      expect(asked.length).toBeGreaterThan(before);
    }
    expect(waits).toEqual([1, 2, 4, 8]);
  });

  test("looked at by one process at a time, however many ask", async () => {
    const pages = {
      "https://busy.com/favicon.ico": async () => {
        await Bun.sleep(30);
        return png();
      },
    };
    const a = iconsOver(pages);
    const b = iconsOver(pages);
    await Promise.all([a.name("busy.com"), b.name("busy.com"), a.name("busy.com"), b.name("m.busy.com")]);
    expect([...a.asked, ...b.asked].filter((u) => u === "https://busy.com/favicon.ico")).toHaveLength(1);
  });

  test("nobody named it for a month: no more looks, until someone does; half a year: it goes", async () => {
    const { icons, asked, clock, name } = iconsOver({ "https://quiet.com/favicon.ico": () => png() });
    await name("quiet.com");
    clock.at += SITE_ICON_LIMITS.restAfterMs + DAY;
    await icons.runDue();
    const before = asked.length;
    expect((await rowOf("quiet.com"))?.dueAt).toBeNull();
    // Shown, it is still served, and the view asks the site nothing.
    expect(typeof (await icons.icon("quiet.com"))).toBe("object");
    clock.at += 10 * DAY;
    await icons.runDue();
    expect(asked).toHaveLength(before);
    await name("quiet.com");
    expect(asked.length).toBeGreaterThan(before);
    clock.at += SITE_ICON_LIMITS.dropAfterMs + DAY;
    expect(await icons.prune()).toBeGreaterThan(0);
    expect(await rowOf("quiet.com")).toBeUndefined();
  });
});
