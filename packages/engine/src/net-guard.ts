import { lookup } from "node:dns/promises";
import type { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";
import { OutboundAddressError } from "@agenteschat/adapters";
import { ValidationError } from "./errors";

/** Resolves a host name to its addresses (injected in tests). */
export type ResolveHost = (host: string) => Promise<string[]>;

export const resolveHostDns: ResolveHost = async (host) => (await lookup(host, { all: true })).map((a) => a.address);

function ipv4Parts(ip: string) {
  return ip.split(".").map((p) => Number(p));
}

/**
 * The eight 16-bit groups of a valid IPv6 literal, in any notation: compressed
 * (`::`), full, or with an embedded dotted IPv4 tail. Classifying the groups (not
 * a prefix string) is what keeps the range checks from being fooled by an
 * alternate spelling of the same address, such as a hex IPv4-mapped form.
 */
type Ipv6Groups = [number, number, number, number, number, number, number, number];

function ipv6Groups(ip: string): Ipv6Groups | null {
  let s = ip;
  const dotted = /:(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (dotted) {
    const [b0 = 0, b1 = 0, b2 = 0, b3 = 0] = dotted.slice(1, 5).map(Number);
    if ([b0, b1, b2, b3].some((n) => n > 255)) return null;
    s = `${s.slice(0, dotted.index + 1)}${((b0 << 8) | b1).toString(16)}:${((b2 << 8) | b3).toString(16)}`;
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const parse = (part: string) => (part === "" ? [] : part.split(":").map((x) => Number.parseInt(x, 16)));
  const head = parse(halves[0] ?? "");
  const tail = halves.length === 2 ? parse(halves[1] ?? "") : [];
  const groups = halves.length === 2 ? [...head, ...new Array(8 - head.length - tail.length).fill(0), ...tail] : head;
  if (groups.length !== 8 || groups.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) return null;
  return groups as Ipv6Groups;
}

/** Private, loopback, link-local (cloud metadata), CGNAT, multicast and reserved addresses. */
export function isBlockedAddress(address: string): boolean {
  let ip = address.toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (isIP(ip) === 6) {
    const g = ipv6Groups(ip);
    if (!g) return true; // can't be classified → treat as internal
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d), in any notation,
    // carry an IPv4 address the socket connects to: check it under the IPv4 rules.
    // This also catches ::1 and :: (as 0.0.0.1 and 0.0.0.0, both blocked below).
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && (g[5] === 0 || g[5] === 0xffff)) {
      return isBlockedAddress(`${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`);
    }
    if ((g[0] & 0xfe00) === 0xfc00) return true; // unique local fc00::/7 (incl. fd00:ec2::254)
    if ((g[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((g[0] & 0xff00) === 0xff00) return true; // multicast ff00::/8
    return false;
  }
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ipv4Parts(ip);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local, incl. 169.254.169.254 metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a === 192 && b === 0) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    return a >= 224; // multicast and reserved
  }
  return true; // not an IP at all
}

/** An address as a number (`bits`: 32 or 128) for the prefix checks of `isGlobalAddress`; null when it isn't one. */
function addressNumber(ip: string): { bits: 32 | 128; n: bigint } | null {
  if (isIP(ip) === 4) return { bits: 32, n: ipv4Parts(ip).reduce((acc, part) => (acc << 8n) | BigInt(part), 0n) };
  const g = isIP(ip) === 6 ? ipv6Groups(ip) : null;
  return g ? { bits: 128, n: g.reduce((acc, group) => (acc << 16n) | BigInt(group), 0n) } : null;
}

/** `a.b.c.d/len` or `x::/len` as a test of an address number of the same family. */
function prefix(cidr: string): (a: { bits: number; n: bigint }) => boolean {
  const [ip = "", len = "0"] = cidr.split("/");
  const net = addressNumber(ip);
  if (!net) throw new Error(`bad prefix ${cidr}`);
  const shift = BigInt(net.bits - Number(len));
  return (a) => a.bits === net.bits && a.n >> shift === net.n >> shift;
}

const anyOf = (cidrs: string[]) => {
  const tests = cidrs.map(prefix);
  return (a: { bits: number; n: bigint }) => tests.some((t) => t(a));
};

/**
 * IPv4 that the IANA IPv4 Special-Purpose Address Registry doesn't mark globally reachable (this network, private,
 * shared CGNAT, loopback, link-local, IETF protocol assignments, documentation, the deprecated 6to4 relay anycast,
 * benchmarking, reserved and limited broadcast), and multicast, which is no unicast destination.
 */
const NOT_GLOBAL_V4 = anyOf([
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.88.99.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
]);
/** Inside 192.0.0.0/24, the two the registry marks globally reachable (PCP and TURN anycast). */
const GLOBAL_V4_EXCEPTIONS = anyOf(["192.0.0.9/32", "192.0.0.10/32"]);

/** Global unicast, the only IPv6 space allocated for the internet. */
const GLOBAL_UNICAST_V6 = prefix("2000::/3");
/**
 * Inside 2000::/3, what the IANA IPv6 Special-Purpose Address Registry doesn't mark globally reachable: the IETF
 * protocol assignments (Teredo, benchmarking, the deprecated ORCHID), documentation (both blocks).
 */
const NOT_GLOBAL_V6 = anyOf(["2001::/23", "2001:db8::/32", "3fff::/20"]);
/** Inside 2001::/23, the ones it marks globally reachable (anycast for PCP, TURN and DNS-SD, AMT, AS112, ORCHIDv2, DRIP). */
const GLOBAL_V6_EXCEPTIONS = anyOf([
  "2001:1::1/128",
  "2001:1::2/128",
  "2001:1::3/128",
  "2001:3::/32",
  "2001:4:112::/48",
  "2001:20::/28",
  "2001:30::/28",
]);
const MAPPED_V4 = prefix("::ffff:0:0/96");
const NAT64_V4 = prefix("64:ff9b::/96");
const SIX_TO_FOUR = prefix("2002::/16");

const v4Of = (n: bigint) => [24n, 16n, 8n, 0n].map((s) => Number((n >> s) & 0xffn)).join(".");

/**
 * Whether an address is globally reachable, by the IANA special-purpose registries for IPv4 and IPv6 (RFC 6890 and
 * its updates): the policy for a callback an outside client names (ADR 0281), at validation and at connect time. An
 * IPv6 address is global only inside 2000::/3 and outside the registry's non-global blocks there; one that carries an
 * IPv4 address the packets reach (IPv4-mapped, the NAT64 well-known prefix, 6to4) only when that IPv4 address is.
 * Everything else is not: unique local, link-local, the deprecated site-local fec0::/10, discard-only, SRv6 SIDs,
 * multicast, IPv4-compatible, loopback and unspecified, and anything that isn't an address.
 */
export function isGlobalAddress(address: string): boolean {
  let ip = address.toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  const a = addressNumber(ip);
  if (!a) return false;
  if (a.bits === 32) return !NOT_GLOBAL_V4(a) || GLOBAL_V4_EXCEPTIONS(a);
  if (MAPPED_V4(a) || NAT64_V4(a)) return isGlobalAddress(v4Of(a.n & 0xffffffffn));
  if (SIX_TO_FOUR(a)) return isGlobalAddress(v4Of((a.n >> 80n) & 0xffffffffn));
  if (!GLOBAL_UNICAST_V6(a)) return false;
  return !NOT_GLOBAL_V6(a) || GLOBAL_V6_EXCEPTIONS(a);
}

/**
 * The addresses no setting lets through: loopback and unspecified, link-local (the cloud metadata address
 * 169.254.169.254 among them), the other clouds' metadata addresses (AWS's fd00:ec2::254, Alibaba's
 * 100.100.100.200), multicast and reserved, and anything that isn't an address.
 */
function alwaysBlocked(address: string): boolean {
  const ip = plainAddress(address);
  if (isIP(ip) === 4) {
    const [a = 0, b = 0] = ipv4Parts(ip);
    // 100.100.100.200: Alibaba Cloud's metadata address, inside the CGNAT range Tailscale uses.
    return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224 || ip === "100.100.100.200";
  }
  const g = isIP(ip) === 6 ? ipv6Groups(ip) : null;
  if (!g) return true;
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xff00) === 0xff00) return true;
  return g[0] === 0xfd00 && g[1] === 0xec2 && g.slice(2, 7).every((n) => n === 0) && g[7] === 0x254;
}

/** An address as the socket sees it: no brackets, lowercase, and an IPv4 address carried in IPv6 as IPv4. */
function plainAddress(address: string): string {
  let ip = address.toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) ip = ip.slice(1, -1);
  if (isIP(ip) !== 6) return ip;
  const g = ipv6Groups(ip);
  if (g?.slice(0, 5).every((n) => n === 0) && (g[5] === 0 || g[5] === 0xffff)) {
    return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
  }
  return ip;
}

let allowedHosts: readonly string[] = [];
let allowedRanges: BlockList | null = null;
/** Loopback addresses written in `OUTBOUND_ALLOW_CIDRS` one by one: a range never opens loopback, `0.0.0.0/0` included. */
let listedLoopback: ReadonlySet<string> = new Set();

/** Whether a host matches `OUTBOUND_ALLOW_HOSTS`: the name itself, or under a `*.suffix` (never the suffix alone). */
function hostOnAllowList(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return allowedHosts.some((entry) => (entry.startsWith("*.") ? h.endsWith(entry.slice(1)) : h === entry));
}

/** Whether an address is in `OUTBOUND_ALLOW_CIDRS`, as the socket sees it or as written (`::1` is listed as `::1`). */
function rangeAllowed(address: string): boolean {
  const ranges = allowedRanges;
  if (!ranges) return false;
  return [plainAddress(address), address.toLowerCase().replace(/^\[|\]$/g, "")].some((ip) => {
    const family = isIP(ip);
    return !!family && ranges.check(ip, family === 6 ? "ipv6" : "ipv4");
  });
}

function isLoopback(address: string): boolean {
  const raw = address.toLowerCase().replace(/^\[|\]$/g, "");
  const g = isIP(raw) === 6 ? ipv6Groups(raw) : null;
  if (g?.slice(0, 7).every((n) => n === 0) && g[7] === 1) return true;
  const ip = plainAddress(address);
  return isIP(ip) === 4 && ip.startsWith("127.");
}

/**
 * Loopback a custom MCP server reaches (`localMcp`): only what the operator listed literally, `127.0.0.1` or `::1`
 * in `OUTBOUND_ALLOW_CIDRS` or `localhost` in `OUTBOUND_ALLOW_HOSTS`. A listed name or suffix that resolves to
 * loopback doesn't count: its DNS isn't the operator's word that this machine is meant.
 */
const loopbackListed = (address: string, host: string) =>
  listedLoopback.has(plainAddress(address)) || (host === "localhost" && allowedHosts.includes("localhost"));

/**
 * The networks a self-hosted server's operator lets typed-in addresses reach (`OUTBOUND_ALLOW_HOSTS`,
 * `OUTBOUND_ALLOW_CIDRS`, ADR 0210): a Tailscale tailnet, a LAN. Set once at boot; called with nothing, it clears
 * both. Hosts are names (`nas.example.com`) or suffixes (`*.tail1234.ts.net`); ranges are CIDRs or single addresses.
 * Throws on an entry that isn't one (the config refuses those first).
 */
export function allowOutbound(list: { hosts?: readonly string[]; cidrs?: readonly string[] } = {}) {
  allowedHosts = (list.hosts ?? []).map((h) => h.trim().toLowerCase().replace(/\.$/, "")).filter(Boolean);
  const cidrs = (list.cidrs ?? []).map((c) => c.trim()).filter(Boolean);
  listedLoopback = new Set(
    cidrs
      .map((c) => c.split("/"))
      .filter(([address = "", bits]) => isLoopback(address) && (bits === undefined || bits === "32" || bits === "128"))
      .map(([address = ""]) => plainAddress(address)),
  );
  if (cidrs.length === 0) {
    allowedRanges = null;
    return;
  }
  const ranges = new BlockList();
  for (const entry of cidrs) {
    const [address = "", bits] = entry.split("/");
    const family = isIP(address);
    if (!family) throw new Error(`Not an address or a CIDR range: ${entry}`);
    const type = family === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) ranges.addAddress(address, type);
    else ranges.addSubnet(address, Number(bits), type);
  }
  allowedRanges = ranges;
}

/**
 * Whether the guard refuses to connect to `address` for `host`: a blocked address (`isBlockedAddress`) unless the
 * operator let it through (`allowOutbound`'s host or range), and never one of `alwaysBlocked`'s.
 */
function refusedAddress(address: string, host: string, localMcp = false, publicOnly = false): boolean {
  // A callback (ADR 0281): only what is globally reachable, never narrower than the general block list.
  if (publicOnly) return isBlockedAddress(address) || !isGlobalAddress(address);
  if (localMcp && isLoopback(address)) return !loopbackListed(address, host);
  if (!isBlockedAddress(address)) return false;
  if (alwaysBlocked(address)) return true;
  return !(hostOnAllowList(host) || rangeAllowed(address));
}

/** Names that only mean this machine: refused whatever is allowed. */
const loopbackName = (host: string) => host === "localhost" || host.endsWith(".localhost");

/**
 * Names that never leave the local network, refused without being resolved, unless the operator allowed the host.
 * Loopback names are refused always, but `localhost` itself for a custom MCP server where the operator listed it.
 */
const dnsPolicyName = (host: string) => host.toLowerCase().replace(/\.$/, "");

function internalNameRefused(rawHost: string, localMcp = false, publicOnly = false): boolean {
  const host = dnsPolicyName(rawHost);
  if (publicOnly) return loopbackName(host) || host.endsWith(".local") || host.endsWith(".internal");
  if (loopbackName(host)) return !(localMcp && host === "localhost" && allowedHosts.includes("localhost"));
  if (!(host.endsWith(".local") || host.endsWith(".internal"))) return false;
  return !hostOnAllowList(host);
}

/**
 * The refusal of an address on a private network, with its host (logged by the server, named by the apps along with
 * the settings that would allow it).
 */
export const internalAddress = (host: string) =>
  new ValidationError("This address points to an internal network", "url.internal", { host });

/** An http:// address for a custom MCP server whose host isn't on the operator's lists (or is public). */
const httpNotListed = (host: string) =>
  new ValidationError(
    "Use an https:// address: http:// reaches only private hosts this server's operator listed",
    "url.http_not_listed",
    { host },
  );

/**
 * What a check lets through past the defaults. `localMcp`: the address of a custom MCP server (ADR 0210, MCP
 * addendum): on hosts and ranges the operator listed, http:// too, and loopback listed literally. An http:// address
 * still never reaches a public host, where what it carries (a key, a token) would cross the internet in clear text.
 */
export interface OutboundReach {
  localMcp?: boolean;
  /**
   * A callback an outside client names (ADR 0281): public addresses only, whatever the operator listed in
   * `OUTBOUND_ALLOW_HOSTS` and `OUTBOUND_ALLOW_CIDRS`. Those let a workspace's people reach the operator's network;
   * a callback address comes from whoever holds an agent's credentials. Never with `localMcp`.
   */
  publicOnly?: boolean;
}

/**
 * Checks a URL a person typed for an outbound connection (custom MCP
 * servers, an org's own storage endpoint): https only, no credentials in
 * it, and neither the host nor any address it resolves to may be private,
 * loopback, link-local or a cloud metadata address (SSRF). DNS can change
 * between this check and the request; the check still stops the obvious
 * cases and every typed-in internal name. Private addresses pass only where
 * the operator allowed them (`allowOutbound`'s hosts and ranges), and then
 * `outboundFetch` checks them again at connect time; loopback and metadata
 * never pass. A custom MCP server's address (`reach.localMcp`) may also be
 * http:// or loopback where the operator listed it (`OutboundReach`).
 */
export async function assertPublicHttpsUrl(
  raw: string,
  resolve: ResolveHost = resolveHostDns,
  reach: OutboundReach = {},
): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ValidationError("Invalid address", "url.invalid");
  }
  const publicOnly = reach.publicOnly === true;
  const local = reach.localMcp === true && !publicOnly;
  const http = local && url.protocol === "http:";
  if (url.protocol !== "https:" && !http) throw new ValidationError("Use an https:// address", "url.https_required");
  if (url.username || url.password)
    throw new ValidationError("The address can't have a user or password", "url.credentials");
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (internalNameRefused(host, local, publicOnly)) throw internalAddress(host);
  let addresses: string[] = [host];
  if (!isIP(host)) {
    try {
      addresses = await resolve(host);
    } catch {
      throw new ValidationError(`Couldn't find ${host}`, "url.not_found", { host });
    }
  }
  if (addresses.length === 0 || addresses.some((address) => refusedAddress(address, host, local, publicOnly))) {
    throw internalAddress(host);
  }
  if (http && addresses.some((address) => !isBlockedAddress(address))) throw httpNotListed(host);
  return url;
}

const HOST_NAME = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Name suffixes that never leave a local network: loopback, mDNS, private use and the special-use ones. */
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".home.arpa", ".test", ".example", ".invalid"];

/**
 * A `Host` header, or a host an operator typed, as one comparable hostname: lower case, one trailing dot dropped.
 * Null for anything else: a port, an IP address (bracketed or not), a single label, a scheme, path or user, a label
 * past 63 characters or a name past 253. The one place every check of a registered host (ADR 0194) reads it.
 */
export function normalizeHost(value: string | null | undefined): string | null {
  if (!value) return null;
  const h = value.toLowerCase().replace(/\.$/, "");
  if (h.length > 253 || isIP(h) || !HOST_NAME.test(h)) return null;
  return h.split(".").every((label) => label.length <= 63) ? h : null;
}

/**
 * Whether a host is a public DNS name, from the name alone (nothing is resolved): dotted, not an IP
 * address, not `localhost` and under no local-only suffix. For a name others read as this server's own
 * (a Web Push contact), never as a check before connecting (`publicHostAddress` resolves).
 */
export function isPublicHostName(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/\.$/, "");
  if (isIP(h) || !HOST_NAME.test(h)) return false;
  return !LOCAL_SUFFIXES.some((suffix) => h.endsWith(suffix));
}

/**
 * A host a person typed for a direct connection (a database): an address
 * to connect to that is not private, loopback, link-local or metadata.
 * Resolved on every new connection (DNS rebinding); the caller connects to
 * the returned address, never to the name again. `internet`: whether people
 * and services on the internet reach it (this server's own address), so the
 * operator's allow-lists (`allowOutbound`) don't make a private one count.
 */
export async function publicHostAddress(
  host: string,
  resolve: ResolveHost = resolveHostDns,
  options: { internet?: boolean } = {},
): Promise<{ ok: true; address: string } | { ok: false; reason: "blocked" | "unreachable" }> {
  const h = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  const refused = (address: string) => (options.internet ? isBlockedAddress(address) : refusedAddress(address, h));
  const nameRefused = options.internet
    ? loopbackName(h) || h.endsWith(".local") || h.endsWith(".internal")
    : internalNameRefused(h);
  if (nameRefused) return { ok: false, reason: "blocked" };
  if (isIP(h)) return refused(h) ? { ok: false, reason: "blocked" } : { ok: true, address: h };
  if (!HOST_NAME.test(h)) return { ok: false, reason: "blocked" };
  let addresses: string[];
  try {
    addresses = await resolve(h);
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  const first = addresses[0];
  if (!first) return { ok: false, reason: "unreachable" };
  if (addresses.some(refused)) return { ok: false, reason: "blocked" };
  return { ok: true, address: first };
}

/** What `fetchPublicJson` hands back: the body and its content type, never a redirect. */
export interface PublicDocument {
  body: Buffer;
  contentType: string | undefined;
}

/**
 * The `lookup` an https request connects through: always the one address checked before. Bun's client asks with
 * `all: true` and sorts what comes back, so that form gets an array; the three-argument form throws
 * "results.sort is not a function" there and fails every fetch.
 */
export function pinnedLookup(address: string, family: number) {
  return (
    _host: string,
    options: { all?: boolean } | undefined,
    callback: (error: Error | null, address: string | { address: string; family: number }[], family?: number) => void,
  ) => {
    if (options?.all) callback(null, [{ address, family }]);
    else callback(null, address, family);
  };
}

/**
 * GETs a document from a public https address someone else named (an OAuth app's metadata document): every
 * address the name resolves to must be public, the socket connects to one of them (IPv4 first: one address is
 * pinned with no fallback, and a server without IPv6 would hang on an AAAA one), no redirect is followed, and the
 * time and the size are capped. Throws an Error whose message is a short reason.
 */
export async function fetchPublicDocument(
  url: URL,
  options: {
    maxBytes: number;
    timeoutMs: number;
    resolve?: (host: string) => Promise<{ address: string; family: number }[]>;
  },
): Promise<PublicDocument> {
  const { request } = await import("node:https");
  if (url.protocol !== "https:" || url.username || url.password) throw new Error("not_https");
  const host = url.hostname.toLowerCase();
  if (!isPublicHostName(host)) throw new Error("host_forbidden");
  const resolve = options.resolve ?? ((h: string) => lookup(h, { all: true, verbatim: true }));
  const addresses = await resolve(host);
  if (addresses.length === 0 || addresses.some((a) => isBlockedAddress(a.address)))
    throw new Error("address_forbidden");
  const pinned = addresses.find((a) => a.family === 4) ?? (addresses[0] as { address: string; family: number });
  return new Promise<PublicDocument>((resolveDoc, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    };
    const req = request(
      {
        protocol: "https:",
        hostname: host,
        port: url.port || 443,
        path: `${url.pathname}${url.search}`,
        method: "GET",
        servername: host,
        headers: { accept: "application/json", "user-agent": "agentes.chat" },
        lookup: pinnedLookup(pinned.address, pinned.family) as never,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          req.destroy(new Error(status >= 300 && status < 400 ? "redirect_forbidden" : "fetch_failed"));
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > options.maxBytes) req.destroy(new Error("too_large"));
          else chunks.push(chunk);
        });
        res.on("end", () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          const type = res.headers["content-type"];
          resolveDoc({ body: Buffer.concat(chunks), contentType: Array.isArray(type) ? type[0] : type });
        });
        res.on("error", fail);
      },
    );
    const timer = setTimeout(() => req.destroy(new Error("timeout")), options.timeoutMs);
    req.on("error", fail);
    req.end();
  });
}

/** Every address a host resolves to, with its family (injected in tests). */
export type ResolveAddresses = (host: string) => Promise<{ address: string; family: number }[]>;

const resolveAddresses: ResolveAddresses = (host) => lookup(host, { all: true, verbatim: true });

/** A request's body as bytes: what the guarded fetch sends (strings, bytes and form parameters). */
function bodyBytes(body: RequestInit["body"]): Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  throw new TypeError("This request body isn't supported here");
}

type CallbackAdmission = (start: () => void) => Promise<void>;

async function afterAdmission(start: () => Promise<Response>, admit: CallbackAdmission): Promise<Response> {
  let response!: Promise<Response>;
  await admit(() => {
    response = start();
    // The request can fail before the admission transaction finishes.
    void response.catch(() => {});
  });
  return response;
}

type CallbackFetch = typeof fetch & {
  withAdmission: (url: string, init: RequestInit, admit: CallbackAdmission) => Promise<Response>;
};

/** Production callbacks admit on a connected socket. A test fetch starts synchronously under the same admission. */
export function dispatchCallback(
  fetchFn: typeof fetch & Partial<Pick<CallbackFetch, "withAdmission">>,
  url: string,
  init: RequestInit,
  admit: CallbackAdmission,
): Promise<Response> {
  return fetchFn.withAdmission
    ? fetchFn.withAdmission(url, init, admit)
    : afterAdmission(() => fetchFn(url, init), admit);
}

/**
 * A `fetch` for hosts people type (a self-hosted password manager's server, ADR 0144), with `assertPublicHttpsUrl`'s
 * checks made on every request, at connect time: https only, no user or password in the address, no internal name,
 * and every address the host resolves to public (not private, loopback, link-local, metadata, CGNAT or reserved). The
 * socket connects to one of those addresses (IPv4 first, `pinnedLookup`), never to the name resolved again, so a
 * name that changes after the check (DNS rebinding) can't move it. A redirect is never followed: it fails as with
 * `redirect: "error"`, or comes back as the 3xx answer itself with `redirect: "manual"`. A refused address throws
 * `OutboundAddressError`, which callers tell from a network failure (a `TypeError`, as `fetch` throws); `signal`
 * aborts the request. Bodies: strings, bytes and form parameters.
 */
export function publicHttpsFetch(
  options: { resolve?: ResolveAddresses; request?: typeof httpsRequest } & OutboundReach = {},
): CallbackFetch {
  const resolve = options.resolve ?? resolveAddresses;
  const publicOnly = options.publicOnly === true;
  const local = options.localMcp === true && !publicOnly;
  const guarded = async (
    input: string | URL | Request,
    init: RequestInit = {},
    admit?: CallbackAdmission,
  ): Promise<Response> => {
    const signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    const http = local && url.protocol === "http:";
    if ((url.protocol !== "https:" && !http) || url.username || url.password) {
      throw new OutboundAddressError("Only https:// addresses without a user or password");
    }
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (internalNameRefused(host, local, publicOnly)) throw new OutboundAddressError();
    const refused = (address: string) =>
      refusedAddress(address, host, local, publicOnly) || (http && !isBlockedAddress(address));
    let pinned: { address: string; family: number };
    const family = isIP(host);
    if (family) {
      if (refused(host)) throw new OutboundAddressError();
      pinned = { address: host, family };
    } else {
      let addresses: { address: string; family: number }[];
      const canceled = Promise.withResolvers<never>();
      const onAbort = () => canceled.reject(signal?.reason);
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        // The resolver may finish long after the deadline. Release the caller without opening a socket.
        addresses = await Promise.race([resolve(host), canceled.promise]);
      } catch {
        signal?.throwIfAborted();
        throw new TypeError(`Couldn't find ${host}`);
      } finally {
        signal?.removeEventListener("abort", onAbort);
      }
      if (addresses.length === 0) throw new TypeError(`Couldn't find ${host}`);
      if (addresses.some((a) => refused(a.address))) throw new OutboundAddressError();
      pinned = addresses.find((a) => a.family === 4) ?? (addresses[0] as { address: string; family: number });
    }
    const body = bodyBytes(init.body);
    // node:https sends no User-Agent where `fetch` does, and some hosts redirect a request without one to an
    // "unsupported browser" page (Meta's OAuth metadata at www.facebook.com).
    const headers: Record<string, string> = { "user-agent": "agentes.chat" };
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    if (body) headers["content-length"] = String(body.byteLength);
    const send =
      options.request ??
      (http ? ((await import("node:http")).request as typeof httpsRequest) : (await import("node:https")).request);
    signal?.throwIfAborted();
    return new Promise<Response>((resolveResponse, reject) => {
      signal?.throwIfAborted();
      const req = send(
        {
          protocol: http ? "http:" : "https:",
          hostname: host,
          port: url.port || (http ? 80 : 443),
          path: `${url.pathname}${url.search}`,
          method: (init.method ?? "GET").toUpperCase(),
          // The name the certificate is checked against, though the socket goes to the pinned address.
          ...(family || http ? {} : { servername: host }),
          headers,
          lookup: pinnedLookup(pinned.address, pinned.family) as never,
          ...(admit ? { agent: false } : {}),
        },
        (res) => {
          const status = res.statusCode ?? 0;
          if (status >= 300 && status < 400 && init.redirect !== "manual") {
            res.resume();
            req.destroy();
            reject(new TypeError("A redirect isn't followed for this address"));
            return;
          }
          const out = new Headers();
          for (const [name, value] of Object.entries(res.headers)) {
            if (value === undefined) continue;
            for (const v of Array.isArray(value) ? value : [value]) out.append(name, v);
          }
          // Pulled as the reader reads: a caller that stops reading (a capped body) stops the socket too.
          // What was already on its way still arrives after that, when the closed stream takes nothing more.
          let stopped = false;
          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              res.on("data", (chunk: Buffer) => {
                if (stopped) return;
                controller.enqueue(new Uint8Array(chunk));
                if ((controller.desiredSize ?? 0) <= 0) res.pause();
              });
              res.on("end", () => {
                if (!stopped) controller.close();
              });
              res.on("error", (error) => controller.error(error));
            },
            pull() {
              res.resume();
            },
            cancel() {
              stopped = true;
              res.destroy();
            },
          });
          const empty = status === 204 || status === 205 || status === 304;
          resolveResponse(new Response(empty ? null : stream, { status, headers: out }));
        },
      );
      const onAbort = () => req.destroy(signal?.reason ?? new DOMException("The operation was aborted.", "AbortError"));
      signal?.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal?.removeEventListener("abort", onAbort));
      req.on("error", (error) =>
        reject(error instanceof DOMException || error?.name === "AbortError" ? error : new TypeError(error.message)),
      );
      const write = () => {
        signal?.throwIfAborted();
        if (req.destroyed) throw new TypeError("Callback connection closed before writing");
        req.end(body ?? undefined);
      };
      if (!admit) {
        write();
        return;
      }
      // An unended ClientRequest opens its socket without writing headers. Use a fresh socket and wait for TLS
      // (including certificate verification), so the revocation locks are acquired only when we can write.
      req.once("socket", (socket) => {
        const admitAndWrite = () => {
          void admit(write).catch((error: unknown) => {
            req.destroy();
            reject(error);
          });
        };
        if (http) {
          if (socket.connecting) socket.once("connect", admitAndWrite);
          else admitAndWrite();
        } else socket.once("secureConnect", admitAndWrite);
      });
    });
  };
  return Object.assign(guarded as typeof fetch, {
    withAdmission: (url: string, init: RequestInit, admit: CallbackAdmission) => guarded(url, init, admit),
  });
}

/**
 * The `fetch` for a callback an outside client names (an MCP event subscription's verification and deliveries, an
 * external agent's outgoing webhook, ADR 0281): `publicHttpsFetch` always, the address checked and pinned at every
 * request and never a redirect followed, and public addresses only (`publicOnly`), whatever `allowPrivateOutbound`,
 * `OUTBOUND_ALLOW_HOSTS` or `OUTBOUND_ALLOW_CIDRS` say. Those let a workspace's people reach the operator's own
 * network for their models and servers; a callback address comes from whoever holds an agent's credentials.
 */
export function callbackFetch(
  options: { resolveHost?: ResolveHost; request?: typeof httpsRequest } = {},
): CallbackFetch {
  const { resolveHost, request } = options;
  return publicHttpsFetch({
    publicOnly: true,
    request,
    ...(resolveHost
      ? { resolve: async (host) => (await resolveHost(host)).map((address) => ({ address, family: isIP(address) })) }
      : {}),
  });
}

/** One rate-limit key per callback hostname, regardless of port or spelling. */
export function callbackHostKey(url: URL): string {
  const host = dnsPolicyName(url.hostname);
  return host.startsWith("[::ffff:") ? plainAddress(host) : host;
}

/** `assertPublicHttpsUrl` for a callback address (ADR 0281): https, public only, the operator's allow-lists ignored. */
export const assertPublicCallbackUrl = (raw: string, resolve?: ResolveHost) =>
  assertPublicHttpsUrl(raw, resolve, { publicOnly: true });

let privateOutbound = false;

/**
 * Lets addresses a workspace names be fetched with plain `fetch`. Off unless the server turns it on at boot, where
 * its operator lets workspaces reach its own network (`allowsPrivateEndpoints`: self-hosted and closed to sign-up, or
 * `MODEL_ENDPOINTS_PRIVATE=true`).
 */
export function allowPrivateOutbound(on = true) {
  privateOutbound = on;
}

const MAX_OWN_REDIRECTS = 3;

/**
 * The `fetch` for an address a workspace's people, agents or connected servers named (a custom MCP server and its
 * token endpoint, the workspace's own bucket, a page an agent reads), never for one the operator set by env:
 * `publicHttpsFetch`, so the address is checked and pinned at every request, not only when it was saved, unless
 * `allowPrivateOutbound` is on and `allowOutbound` named nothing. `ownRedirects` follows a 307 or 308 that stays on
 * the same origin (a trailing slash, a moved path), each hop checked and pinned again: what the request carries never
 * leaves the host it was meant for.
 */
export function outboundFetch(
  options: { resolveHost?: ResolveHost; ownRedirects?: boolean; request?: typeof httpsRequest } & OutboundReach = {},
): typeof fetch {
  // With an allow-list set, the private addresses it lets through are only safe pinned and checked at connect time
  // (DNS rebinding onto a metadata address), so the plain fetch is never used then.
  if (privateOutbound && !allowedHosts.length && !allowedRanges) return fetch;
  const { resolveHost } = options;
  const pinned = publicHttpsFetch({
    request: options.request,
    localMcp: options.localMcp,
    ...(resolveHost
      ? { resolve: async (host) => (await resolveHost(host)).map((address) => ({ address, family: isIP(address) })) }
      : {}),
  });
  if (!options.ownRedirects) return pinned;
  const following = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    let at = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    for (let hop = 0; ; hop++) {
      const res = await pinned(at, { ...init, redirect: "manual" });
      const location = res.headers.get("location");
      if ((res.status !== 307 && res.status !== 308) || !location || hop >= MAX_OWN_REDIRECTS) return res;
      const next = new URL(location, at);
      if (next.origin !== at.origin) return res;
      await res.body?.cancel();
      at = next;
    }
  };
  return following as typeof fetch;
}
