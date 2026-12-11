# packages/ui: the kit

The web and desktop apps' parts, tokens and styles (exported from `src/index.ts`); the phone has its own kit
(`apps/mobile/AGENTS.md`). Each rule names its check: a test, or a counter (`apps/web/test/ratchets/<name>.json`, a
count per file: CI fails when a file's count rises above the committed one, so a raised count shows in the JSON's diff
for the reviewer), or a UI counter (`scripts/ui-counters.ts`: CI fails a pull request that raises its total over the
commit it sits on). [advisory]: nothing fails yet. [judgment]: a reviewer decides.

## Tokens

- `src/styles/tokens.css` is the one source of the tokens: after a change, `bun run tokens` in `packages/tokens`
  regenerates the TypeScript twin the phone, the emails and the error page read. [`packages/tokens/test/tokens.test.ts`]
  Icons are generated from `docs/design/icons` (`bun run icons` here). [`test/design-source.test.ts`]
- Spacing is `--space-1` 4, `-2` 8, `-3` 12, `-4` 16, `-6` 24, `-8` 32, `--form-gap`, `--row-py`, `--dialog-pad`:
  `tokens.css` is the one sheet with raw values. [counters `spacing-raw`, `spacing-offscale`,
  `apps/web/test/spacing-ratchet.test.ts`]
- Group by space, never a drawn `border-top/bottom: 1px solid var(--line…)`. [counter `hairlines`, same test]
- Type `--text-*`, never a font size in px or rem [UI counter `type-raw`]; radius `--radius-*`, control heights
  `--control-h-sm|md|lg` (32, 40, 48) [advisory].
- A width query uses the breakpoints of `apps/web/src/responsive.css`: 640, 760, 1199 (641, 761, 1200 as a lower
  bound), never em or rem. [UI counter `breakpoints`]
- The agent colour only in an agent's identity. [`test/design-source.test.ts`]
- Text wraps: no new `text-overflow: ellipsis`. [counter `ellipsis`, `apps/web/test/wrap-and-fit-css.test.ts`]
- No transition on `all`. The theme changes only through `switchTheme`. [`test/no-blink.test.ts`]

## Parts

- Fix a part here, where every caller routes through, then fix its callers in `apps/web`, `apps/desktop` and its phone
  twin in the same change. A need an app has (a variant, a size, a state) becomes a prop here, not app CSS. [judgment]
- One dialog frame (`Dialog`, `DetailsDialog`), one fold (`Disclosure`, closed by default), one settings row
  (`Section`, `SettingRow`), one bulk bar (`BulkBar`), one ⋯ (`MoreMenu`). [`test/kit-frames.test.tsx`]
- An icon-only × anywhere in the kit is `CloseButton`. [`apps/web/test/dialog-primitive.test.ts`]
- Pending: `Locked` turns off every control inside it; `Button loading` keeps its width. Loading: `Skeleton*`. Empty:
  `EmptyState`. [`test/locked-composites.test.tsx`, `test/loading.test.tsx`]
- Words come from the app (`KitWords`); no literal text in `src/`. [`test/kit-frames.test.tsx`,
  `apps/web/test/i18n-guard.test.ts`]

## Checks and pictures

- A layout rule with no check gets one in `scripts/geometry/rules.js`, with an offender and a sound twin in
  `scripts/geometry/fixture.html`. Run locally only `bun test scripts/geometry/check.test.ts`. [that test]
- Tests never pin a stylesheet's values. [counter `css-value-pins`, `apps/web/test/text-pin-ratchet.test.ts`]
- Every part and every new state gets a story in `stories/<Component>.stories.tsx` (title `Kit/<Group>/<Name>`, CSF3,
  `component` in the meta, one export per state named in plain words, no network, fixed time, made-up names). The pull
  request lists the pictures it means to change: `Pictures: Kit/Actions/Button`. [advisory: the Catalog workflow reports]
- A pull request that changes `src/` here or `packages/tokens` and a picture waits for a maintainer (its status
  `Pictures` is pending). Never leave it with nobody watching: `gh pr checks <number> --watch --fail-fast --interval 60`
  in the background; merge once `Pictures` says "Accepted by a maintainer.", or fix what the note says. How to read its
  end: `tools/catalog/README.md`, "While a person looks". [advisory]
- CI type-checks, builds and pictures every story. When a part's props change, its stories change in the same pull
  request. A part that takes its size from its parent gets a parent with the size the app gives it, or its picture is
  blank. How stories, pictures and the `Pictures:` line work: `tools/catalog/README.md`. [the Catalog check fails on a
  story that no longer compiles; a blank or broken picture is listed in its summary]
