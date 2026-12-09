/** Exclude upstream service names, protocol URLs and technical domains from the visible-copy audit. */
export function upstreamBrandLeaks(tree: object, allowed: readonly string[], prefix = ""): string[] {
  return Object.entries(tree).flatMap(([key, value]) => {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof value === "string") {
      const visible = value
        .replace(/agentes\.chat Cloud\b/g, "")
        .replace(/https?:\/\/[^\s"'<>]+/g, "")
        .replace(/\b[\w-]+(?:\.[\w-]+)*\.agentes\.chat\b/g, "")
        .replace(/\b[\w.+-]+@agentes\.chat\b/g, "");
      return !allowed.includes(path) && /agentes\.chat/i.test(visible) ? [path] : [];
    }
    return value && typeof value === "object" ? upstreamBrandLeaks(value, allowed, path) : [];
  });
}
