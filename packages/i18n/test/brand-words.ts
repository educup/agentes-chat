export const BRAND_POLICIES = {
  shared: {
    literal: [
      "audit.operatorRead.who.cloud",
      "feedback.goesCloud",
      "feedback.offer.goesCloud",
      "settings.about.basedOn",
    ],
    cloud: ["auth.server.intoCloud", "hosting.cloud.name"],
  },
  desktop: {
    literal: ["first.addCloud", "place.cloud", "servers.cloud"],
    cloud: ["first.addCloud", "prefs.thisMac.otherWorkspaceDesc", "prefs.thisMac.placeCloud"],
  },
  mobile: {
    literal: ["me.addWorkspaceCreateSub"],
    cloud: ["auth.server.footCloud", "auth.server.menuCloud", "auth.server.menuCloudRow", "me.addWorkspaceCreateSub"],
  },
} satisfies Record<string, Policy>;

interface Policy {
  /** Keys whose purpose is to name upstream, its support team or its attribution. */
  literal: readonly string[];
  /** Keys that may mention the Cloud alongside otherwise branded product copy. */
  cloud: readonly string[];
}

function upstreamBrandEntries(tree: object, policy: Policy, prefix = ""): [string, string][] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      let visible = value
        .replace(/https?:\/\/[^\s"'<>]+/g, "")
        .replace(/\b[\w-]+(?:\.[\w-]+)*\.agentes\.chat\b/g, "")
        .replace(/\b[\w.+-]+@agentes\.chat\b/g, "");
      if (policy.cloud.includes(path)) visible = visible.replace(/agentes\.chat Cloud\b/g, "");
      // Literal allowances cannot grant a Cloud exemption.
      const unexpectedCloud = /agentes\.chat Cloud\b/.test(visible);
      return unexpectedCloud || (!policy.literal.includes(path) && /agentes\.chat/i.test(visible))
        ? [[path, value]]
        : [];
    }
    return value && typeof value === "object" ? upstreamBrandEntries(value, policy, path) : [];
  });
}

export const upstreamBrandLeaks = (tree: object, policy: Policy) =>
  upstreamBrandEntries(tree, policy).map(([path]) => path);

/** Freeze the exact legacy templates so new or edited display copy must use {{brandName}}. */
export function rawBrandSignature(tree: object, policy: Policy): string {
  const entries = upstreamBrandEntries(tree, policy).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return new Bun.CryptoHasher("sha256").update(JSON.stringify(entries)).digest("hex");
}
