/** Rendered mention cases shared by the web and engine tests. */
export const MENTION_FIXTURES = [
  { text: "“@all”", active: [] },
  { text: '"@all".', active: [] },
  { text: "Sample `first\n@all\nlast`", active: [] },
  { text: "[[Meetings|@all]]", active: [] },
  { text: "\u00a0> @all", active: [] },
  { text: "[@all](https://example.com)", active: [] },
  { text: "@all/package", active: [] },
  { text: "- Item\n  ```ts\n@all visible after the list", active: ["all"] },
  { text: "Meeting @all, example `@dev`", active: ["all"] },
];
