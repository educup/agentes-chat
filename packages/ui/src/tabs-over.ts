/**
 * Which of a strip's tabs go into its "More" menu (by index): the last ones first, never the chosen one (`chosen`, -1
 * for none). `widths` are the tabs' own, `room` the strip's, `gap` what stands between two, `button` More's own. More
 * shows whenever its menu holds something: always when `held` (the menu has tabs of its own), else only once the tabs
 * don't all fit.
 */
export function tabsOver(
  widths: number[],
  room: number,
  gap: number,
  button: number,
  chosen: number,
  held: boolean,
): number[] {
  // Half a pixel for the subpixel widths the browser rounds.
  const fits = (used: number) => used <= room + 0.5;
  if (!held && fits(widths.reduce((sum, w) => sum + w + gap, -gap))) return [];
  let used = button + (chosen >= 0 ? (widths[chosen] ?? 0) + gap : 0);
  const over: number[] = [];
  widths.forEach((w, i) => {
    if (i === chosen) return;
    if (over.length === 0 && fits(used + w + gap)) used += w + gap;
    else over.push(i);
  });
  return over;
}
