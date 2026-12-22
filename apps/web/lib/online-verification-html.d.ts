// Only the non-executing HTML parser bundled with the pinned Next release is used.
declare module 'next/dist/compiled/node-html-parser/index.js' {
  interface Element {
    readonly rawText: string;
    readonly structuredText: string;
    getAttribute(name: string): string | undefined;
    querySelectorAll(selector: string): Element[];
    replaceWith(markup: string): void;
  }
  const parser: { parse(source: string): Element };
  export default parser;
}
