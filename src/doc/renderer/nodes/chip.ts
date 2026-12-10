// A labelled box for content Review-MD shows but does not edit (front matter, raw HTML, math). Built with DOM calls only.
export function chip(kind: string, label: string): { dom: HTMLElement; body: HTMLElement } {
  const dom = document.createElement('div');
  dom.className = 'rmd-chip';
  dom.setAttribute('data-node', kind);
  dom.contentEditable = 'false';
  const head = document.createElement('div');
  head.className = 'rmd-chip-label';
  head.textContent = label;
  const body = document.createElement('div');
  body.className = 'rmd-chip-body';
  dom.append(head, body);
  return { dom, body };
}

/** The original text, as text, in a pre. */
export function sourceBlock(text: string): HTMLElement {
  const pre = document.createElement('pre');
  const code = document.createElement('code');
  code.textContent = text;
  pre.append(code);
  return pre;
}
