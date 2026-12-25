// Bind translated labels to their nodes so relabeling preserves interactive state.
const labels = new WeakMap<Node, (() => void)[]>();

export function bindLabel(node: Node, update: () => void): void {
  const updates = labels.get(node);
  if (updates) updates.push(update);
  else labels.set(node, [update]);
  update();
}

export function translatedText(read: () => string): Text {
  const node = document.createTextNode("");
  bindLabel(node, () => {
    const text = read();
    if (node.data !== text) node.data = text;
  });
  return node;
}

export function relabelTree(root: Node): void {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT);
  do {
    labels.get(walker.currentNode)?.forEach((update) => update());
  } while (walker.nextNode());
}
