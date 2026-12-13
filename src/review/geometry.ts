import type { EditorView } from '@milkdown/kit/prose/view';

const MAX_COORDS_LOOKUPS = 64;

/** Positions arrive in ascending order. A missing decoration can use the last measured top once the lookup budget runs out. */
export function renderedTops(view: Pick<EditorView, 'dom' | 'coordsAtPos'>, positions: ReadonlySet<number>): Map<number, number> {
  const elements = new Map<number, HTMLElement>();
  // The sanitizer strips data attributes. Only our decoration elements carry these positions.
  for (const el of view.dom.querySelectorAll<HTMLElement>('.rmd-hl[data-review-pos], .rmd-earmark[data-review-pos]')) {
    const pos = Number(el.dataset.reviewPos);
    if (!positions.has(pos)) continue;
    const previous = elements.get(pos);
    // Prefer the highlighted text box to the gutter widget at the same position.
    if (!previous || (previous.classList.contains('rmd-earmark') && el.classList.contains('rmd-hl'))) elements.set(pos, el);
  }

  const tops = new Map<number, number>();
  let remaining = MAX_COORDS_LOOKUPS;
  let top: number | undefined;
  for (const pos of positions) {
    const el = elements.get(pos);
    if (el) top = el.getBoundingClientRect().top;
    else if (remaining > 0) {
      remaining--;
      top = view.coordsAtPos(pos).top;
    }
    if (top !== undefined) tops.set(pos, top);
  }
  return tops;
}
