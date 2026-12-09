/** The @handle and its location in the written message. Emails do not match. */
export function mentionTokens(body: string) {
  return Array.from(body.matchAll(/(^|[^\w@.])@([a-zA-Z0-9][a-zA-Z0-9_-]{1,31})(?![\w@-])/g), (match) => ({
    handle: (match[2] ?? "").toLowerCase(),
    at: match.index + (match[1]?.length ?? 0),
  }));
}
