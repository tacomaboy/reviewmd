// Reading a parsed tree of untrusted HTML or SVG without being redirected by DOM clobbering. In a form, a named control
// (or image) shadows the form's own properties: `<form><input name="nodeType">` makes `form.nodeType` the input. Every
// property read here goes through the getter (or method) taken from the prototype, as DOMPurify does, which no named
// control can shadow. Taken on first use, so the module can be loaded where there is no DOM (it is then never called).

function getterOf<T>(proto: () => object, name: string): (n: Node) => T {
  let get: ((this: Node) => unknown) | undefined;
  return (n) => {
    if (get === undefined) {
      get = Object.getOwnPropertyDescriptor(proto(), name)?.get;
      if (get === undefined) throw new TypeError(`no getter ${name}`);
    }
    return get.call(n) as T;
  };
}

export const nodeTypeOf = getterOf<number>(() => Node.prototype, 'nodeType');
export const firstChildOf = getterOf<Node | null>(() => Node.prototype, 'firstChild');
export const nextSiblingOf = getterOf<Node | null>(() => Node.prototype, 'nextSibling');
export const parentOf = getterOf<Node | null>(() => Node.prototype, 'parentNode');
/** A text or comment node's text (CharacterData's own getter: some DOMs answer null from Node's nodeValue for text). */
export const nodeValueOf = getterOf<string | null>(() => CharacterData.prototype, 'data');
export const localNameOf = getterOf<string>(() => Element.prototype, 'localName');
export const namespaceOf = getterOf<string | null>(() => Element.prototype, 'namespaceURI');
export const attributesOf = getterOf<NamedNodeMap>(() => Element.prototype, 'attributes');
let getAttributeFn: ((this: Element, name: string) => string | null) | undefined;
export const attributeOf = (el: Element, name: string): string | null => (getAttributeFn ??= Element.prototype.getAttribute).call(el, name);
