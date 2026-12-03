import type { MarkViewConstructor } from '@milkdown/kit/prose/view';
import { classifyHref, EXTERNAL_REL, githubBlobUrl, type LinkContext } from '../../links';

/**
 * A link in the document. External links open in a new tab without a referrer or opener. A relative link opens that file
 * on GitHub at the PR's head commit, in a new tab. A `#fragment` link has no address at all (the app's router lives in the
 * hash, so a middle-click, Ctrl-click or "copy link" on `#/other/repo/pull/9` would open another pull request): it is a
 * focusable `role="link"` that the editor scrolls on click, Enter or Space.
 * Anything else was already refused when the document was parsed; if it reaches here it renders as plain text.
 */
/** The fragment links this module drew for Markdown links: the only elements the editor scrolls for (N3). */
export const markdownFragmentLinks = new WeakSet<Element>();

export function linkView(ctx: LinkContext | undefined): MarkViewConstructor {
  return (mark) => {
    const href = String(mark.attrs.href);
    const kind = classifyHref(href);
    const target = kind === 'relative' ? (ctx ? githubBlobUrl(ctx, href) : null) : kind === 'refused' ? null : href;
    if (target === null) {
      const span = document.createElement('span');
      span.setAttribute('data-role', 'inert-link');
      return { dom: span, contentDOM: span };
    }
    const a = document.createElement('a');
    if (typeof mark.attrs.title === 'string') a.setAttribute('title', mark.attrs.title);
    if (kind === 'fragment') {
      a.setAttribute('data-fragment', target.slice(1));
      a.setAttribute('role', 'link');
      a.setAttribute('tabindex', '0');
      markdownFragmentLinks.add(a);
    } else {
      a.setAttribute('href', target);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', EXTERNAL_REL);
    }
    return { dom: a, contentDOM: a };
  };
}
