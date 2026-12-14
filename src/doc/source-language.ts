// The Source view's Markdown language, in one place: the Worker runs this same parser to decide whether the Source view
// may use it (R96), so the two must never differ.
import { markdown } from '@codemirror/lang-markdown';
import type { LanguageSupport } from '@codemirror/language';

export function sourceMarkdown(): LanguageSupport {
  return markdown();
}
