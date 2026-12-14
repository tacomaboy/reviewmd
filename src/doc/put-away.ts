/**
 * R126: the view that is not shown (Rendered or Source). It is put away with a class (doc.css: content-visibility:
 * hidden), which keeps its layout, so coming back to it lays nothing out again; the `hidden` attribute (display: none)
 * threw the layout away, and every return paid for it in full. `inert` and `aria-hidden` keep it out of the focus order
 * and the accessibility tree as well.
 */
export const putAway = (off: boolean): { className?: string; inert?: boolean; 'aria-hidden'?: true } => (off ? { className: 'rmd-view-off', inert: true, 'aria-hidden': true } : {});
