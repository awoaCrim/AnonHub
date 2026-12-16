import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import markdownItKatex from "@vscode/markdown-it-katex";
import hljs from "highlight.js";
import MarkdownIt from "markdown-it";

const require = createRequire(import.meta.url);

/**
 * Formulas are typeset here, in Node: the page runs no script. A formula cannot ask for more than KaTeX's bounded
 * expansion and size, nor for links or other trusted commands.
 */
const KATEX = Object.freeze({ throwOnError: false, trust: false, maxSize: 20, maxExpand: 500, output: "html", strict: "ignore" });

const markdown = new MarkdownIt({
  // Raw HTML in the text is shown as text: a Markdown document is content, its look is the theme's.
  html: false,
  linkify: false,
  typographer: false,
  highlight: (code, language) => {
    const known = language && hljs.getLanguage(language) ? language : undefined;
    const body = known ? hljs.highlight(code, { language: known, ignoreIllegals: true }).value : markdown.utils.escapeHtml(code);
    return `<pre><code class="hljs">${body}</code></pre>`;
  },
}).use(markdownItKatex.default ?? markdownItKatex, KATEX);

// The page loads nothing: a picture is shown only when it is carried in the document itself.
markdown.renderer.rules.image = (tokens, index) => {
  const token = tokens[index];
  const source = token.attrGet("src") ?? "";
  const alt = markdown.utils.escapeHtml(token.content);
  return /^data:image\/(png|jpeg|gif|webp);base64,/i.test(source) ? `<img src="${markdown.utils.escapeHtml(source)}" alt="${alt}">` : alt;
};

/** KaTeX's stylesheet with its WOFF2 fonts inline, read once and only when a document has a formula. */
let katexStyles;
function katexStylesheet() {
  if (katexStyles !== undefined) return katexStyles;
  const dist = dirname(require.resolve("katex/dist/katex.min.css"));
  const css = readFileSync(join(dist, "katex.min.css"), "utf8");
  katexStyles = css.replace(/src:\s*url\(fonts\/([\w-]+)\.woff2\)\s*format\("woff2"\)[^;}]*/g, (_match, font) => {
    const data = readFileSync(join(dist, "fonts", `${font}.woff2`)).toString("base64");
    return `src:url(data:font/woff2;base64,${data}) format("woff2")`;
  });
  return katexStyles;
}

const THEME = `
:root{color:#181818;background:#fff}
body{margin:0;font:16px/1.75 "Noto Sans CJK SC","Noto Sans SC","Noto Sans",sans-serif,"Noto Color Emoji";-webkit-font-smoothing:antialiased}
article{padding:40px 48px}
article>:first-child{margin-top:0}article>:last-child{margin-bottom:0}
h1,h2,h3,h4{font-weight:600;line-height:1.4;margin:32px 0 12px}
h1{font-size:28px}h2{font-size:22px}h3{font-size:18px}h4{font-size:16px}
p,ul,ol,blockquote,table,pre,.katex-block{margin:0 0 16px}
ul,ol{padding-left:24px}li{margin:4px 0}li>ul,li>ol{margin:4px 0 0}
a{color:#0a66d8;text-decoration:none}
strong{font-weight:600}
hr{border:0;border-top:1px solid #e6e6e6;margin:28px 0}
blockquote{padding:0 0 0 16px;border-left:4px solid #e6e6e6;color:#6a6a6a}
code{font:14px/1.6 "Noto Sans Mono","DejaVu Sans Mono",monospace;background:#f4f4f5;border-radius:6px;padding:2px 6px}
pre{background:#f7f7f8;border-radius:12px;padding:16px 20px;overflow:hidden;white-space:pre-wrap;word-break:break-word}
pre code{background:none;padding:0;border-radius:0}
table{border-collapse:collapse;width:100%;font-size:15px}
th,td{text-align:left;padding:8px 12px;border-bottom:1px solid #ececec;vertical-align:top}
th{font-weight:600;border-bottom-color:#d9d9d9}
img{max-width:100%;border-radius:12px}
.katex-block{overflow:hidden}.katex{font-size:1.08em}
.hljs-comment,.hljs-quote{color:#8a8a8a}
.hljs-keyword,.hljs-selector-tag,.hljs-literal,.hljs-built_in{color:#a3215b}
.hljs-string,.hljs-regexp,.hljs-addition{color:#2f6f3e}
.hljs-number,.hljs-symbol,.hljs-bullet{color:#9a5b00}
.hljs-title,.hljs-section,.hljs-function .hljs-title{color:#1f4fa3}
.hljs-attr,.hljs-attribute,.hljs-variable,.hljs-type,.hljs-params{color:#5b3fa0}
.hljs-meta,.hljs-deletion{color:#b23b3b}
`;

/** A Markdown document as the themed static HTML the browser renders. */
export function markdownDocument(text) {
  const body = markdown.render(text);
  const math = body.includes('class="katex');
  return `<style>${math ? katexStylesheet() : ""}${THEME}</style><article>${body}</article>`;
}
