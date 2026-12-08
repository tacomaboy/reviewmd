// R122: keeps the Markdown parser's cost on one long paragraph linear. No imports (it is a remark plugin by shape).
//
// The cause it removes. micromark tokenizes a paragraph's text as runs of `data` tokens. A run ends wherever some
// construct might start (GFM's literal autolinks make that every word start; `&`, `<`, `!`, `]`, `\` and others do it
// too), and when no construct matches there, micromark opens a new `data` token right after the one it closed. Its
// resolver then merges each run of neighbouring `data` tokens with `events.splice(...)` on the paragraph's whole event
// list: one splice per line, each moving everything after it, so a paragraph of n lines costs n². On top of that, V8
// moves the elements of an array about ten times slower once the array has been promoted to the old generation, which
// depends on when a garbage collection happens to run: the same 16,000-line paragraph took about 0.2 s or about 2.5 s,
// and the parse timer admitted or refused it at random.
//
// The fix, with micromark's public extension API only. A construct registered for every character (`null`) and tried
// after all the others matches exactly where every other construct failed, and takes that one character as a token
// of its own. `data` tokens are then never neighbours, so the resolver never splices. The token is compiled by the
// same two handlers as `data`, so the syntax tree, positions included, is the one the parser built before
// (linear-text.test.ts compares the two on the corpus, on adversarial strings and on random ones).
const TOKEN = 'reviewmdText';

type Code = number | null;
type State = (code: Code) => State | undefined;
type Effects = { enter(type: string): unknown; exit(type: string): unknown; consume(code: Code): void };
type Token = unknown;
type CompileContext = { config: { enter: Record<string, (this: CompileContext, token: Token) => void>; exit: Record<string, (this: CompileContext, token: Token) => void> } };

const catchAll = {
  name: TOKEN,
  // After every other construct for the same character: this one matches only where all of them failed.
  add: 'after',
  tokenize(effects: Effects, ok: State): State {
    return (code) => {
      effects.enter(TOKEN);
      effects.consume(code);
      effects.exit(TOKEN);
      return ok;
    };
  },
} as const;

/**
 * The micromark extension: the catch-all construct, in text. Strings (link titles, addresses, fence info) do not need
 * it: measured, their cost is linear as micromark builds them (linear-text.test.ts keeps watch on a long title).
 */
export const linearTextSyntax = { text: { null: catchAll } } as const;

/** The syntax-tree extension: the catch-all's token is text, exactly as a `data` token is. */
export const linearTextFromMarkdown = {
  enter: { [TOKEN](this: CompileContext, token: Token) { this.config.enter.data!.call(this, token); } },
  exit: { [TOKEN](this: CompileContext, token: Token) { this.config.exit.data!.call(this, token); } },
};

type Processor = { data(): { micromarkExtensions?: unknown[]; fromMarkdownExtensions?: unknown[] } };

/** The remark plugin that adds both. It changes no tree; it only keeps the parser from doing quadratic work. */
export function remarkLinearText(this: unknown): void {
  const data = (this as Processor).data();
  (data.micromarkExtensions ??= []).push(linearTextSyntax);
  (data.fromMarkdownExtensions ??= []).push(linearTextFromMarkdown);
}
