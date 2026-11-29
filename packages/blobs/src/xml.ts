import { SaxesParser } from "saxes";

type Element = { name: string; text: string; children: Element[] };

/** Bounded provider XML (S3 lists and STS). Fail closed on incomplete or ambiguous responses. */
export function parseXml(bytes: Uint8Array, rootName: string): Element {
  const parser = new SaxesParser();
  const stack: Element[] = [];
  let root: Element | undefined;
  parser.on("doctype", () => {
    throw new Error("Unexpected provider XML doctype");
  });
  parser.on("opentag", ({ name }) => {
    if (stack.length > 16) throw new Error("Invalid provider XML");
    const node = { name, text: "", children: [] };
    stack.at(-1)?.children.push(node);
    root ??= node;
    stack.push(node);
  });
  parser.on("text", (text) => {
    const current = stack.at(-1);
    if (current) current.text += text;
  });
  parser.on("closetag", () => {
    stack.pop();
  });
  try {
    parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
  } catch {
    throw new Error("Invalid provider XML");
  }
  if (root?.name !== rootName) throw new Error("Unexpected provider response");
  return root;
}
export function child(parent: Element, name: string) {
  const nodes = parent.children.filter((node) => node.name === name);
  if (nodes.length !== 1 || !nodes[0]) throw new Error("Incomplete provider response");
  return nodes[0];
}
