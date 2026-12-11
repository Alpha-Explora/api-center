import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import ts from "typescript";

export const CODE_FILE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;

const GENERATED = [/(^|\/)dist\//, /(^|\/)\.next\//, /(^|\/)node_modules\//, /(^|\/)next-env\.d\.ts$/, /(^|\/)coverage\//];

const DIRECTIVES = [
  /^\s*eslint(-disable|-enable)?(-next-line|-line)?\b/,
  /^\s*globals?\s/,
  /^\s*@ts-(ignore|expect-error|nocheck|check)\b/,
  /^\/\s*<(reference|amd-module|amd-dependency)\b/,
  /[#@]__(PURE|NO_SIDE_EFFECTS)__/,
  /^\s*(istanbul|c8|v8)\s+ignore\b/,
  /^\s*prettier-ignore\b/,
  /@(jest|vitest)-environment\b/,
  /^\s*webpack[A-Z]\w*\s*:/,
  /^\s*@vite-ignore\b/,
];

const JSDOC_TYPE_TAG = /@(type|typedef|callback|template|satisfies|import|overload|this|enum|implements|extends|augments)\b|@(param|returns?|property|prop)\s*\{/;
const JS_SOURCE = /\.(js|jsx|mjs|cjs)$/;
const PUBLISHED_API = [/^packages\/sdk\/src\//, /^packages\/contracts\/src\//];

export function codeFiles(paths = []) {
  return execFileSync("git", ["ls-files", "-z", "--", ...paths], { encoding: "utf8" })
    .split("\0")
    .filter((file) => CODE_FILE.test(file) && !GENERATED.some((pattern) => pattern.test(file)));
}

export function isDirective({ file, body, jsdoc }) {
  if (DIRECTIVES.some((pattern) => pattern.test(body))) return true;
  if (jsdoc && JS_SOURCE.test(file) && JSDOC_TYPE_TAG.test(body)) return true;
  return jsdoc && PUBLISHED_API.some((pattern) => pattern.test(file.replaceAll("\\", "/")));
}

function scriptKind(file) {
  if (/\.tsx$/.test(file)) return ts.ScriptKind.TSX;
  if (/\.jsx$/.test(file)) return ts.ScriptKind.JSX;
  if (JS_SOURCE.test(file)) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function findComments(file, text = readFileSync(file, "utf8")) {
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, scriptKind(file));
  const found = new Map();
  const containers = [];
  const collect = (ranges) => {
    for (const range of ranges ?? []) {
      if (found.has(range.pos)) continue;
      const raw = text.slice(range.pos, range.end);
      const block = range.kind === ts.SyntaxKind.MultiLineCommentTrivia;
      const jsdoc = block && raw.startsWith("/**") && raw.length > 4;
      const body = block ? raw.slice(jsdoc ? 3 : 2, -2) : raw.slice(2);
      found.set(range.pos, {
        file,
        pos: range.pos,
        end: range.end,
        line: source.getLineAndCharacterOfPosition(range.pos).line + 1,
        endLine: source.getLineAndCharacterOfPosition(range.end).line + 1,
        block,
        jsdoc,
        raw,
        directive: isDirective({ file, body, jsdoc }),
      });
    }
  };
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxExpression && !node.expression) containers.push({ pos: node.getStart(source), end: node.end });
    collect(ts.getLeadingCommentRanges(text, node.pos));
    collect(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(source)) visit(child);
  };
  visit(source);
  for (const comment of found.values()) {
    const container = containers.find((span) => span.pos <= comment.pos && comment.end <= span.end);
    if (container) comment.jsxContainer = container;
  }
  return [...found.values()].sort((first, second) => first.pos - second.pos);
}

export function proseComments(file, text) {
  return findComments(file, text).filter((comment) => !comment.directive);
}

export function groupComments(text, comments) {
  const groups = [];
  for (const comment of comments) {
    const previous = groups.at(-1)?.at(-1);
    const adjacent = previous && !previous.block && !comment.block && comment.line === previous.endLine + 1
      && ownsLines(text, previous) && ownsLines(text, comment);
    if (adjacent) groups.at(-1).push(comment);
    else groups.push([comment]);
  }
  return groups;
}

function lineBounds(text, pos, end) {
  const lineStart = text.lastIndexOf("\n", pos - 1) + 1;
  const newline = text.indexOf("\n", end);
  return { lineStart, lineEnd: newline === -1 ? text.length : newline };
}

export function ownsLines(text, comment) {
  const { lineStart, lineEnd } = lineBounds(text, comment.pos, comment.end);
  return text.slice(lineStart, comment.pos).trim() === "" && text.slice(comment.end, lineEnd).trim() === "";
}

export function linesShed(text, comments) {
  return comments
    .filter((comment) => ownsLines(text, comment))
    .reduce((sum, comment) => sum + comment.endLine - comment.line + 1, 0);
}

function lineIsBlank(text, start) {
  const newline = text.indexOf("\n", start);
  return text.slice(start, newline === -1 ? text.length : newline).trim() === "";
}

function nextLineStart(text, lineEnd) {
  return lineEnd < text.length ? lineEnd + 1 : lineEnd;
}

function deleteOne(text, pos, end) {
  const { lineStart, lineEnd } = lineBounds(text, pos, end);
  const before = text.slice(lineStart, pos);
  const after = text.slice(end, lineEnd);
  if (before.trim() === "" && after.trim() === "") {
    let cutEnd = nextLineStart(text, lineEnd);
    const previousLineStart = lineStart === 0 ? -1 : text.lastIndexOf("\n", lineStart - 2) + 1;
    const blankAbove = lineStart === 0 || lineIsBlank(text, previousLineStart);
    if (blankAbove && cutEnd < text.length && lineIsBlank(text, cutEnd)) {
      cutEnd = nextLineStart(text, lineBounds(text, cutEnd, cutEnd).lineEnd);
    }
    return text.slice(0, lineStart) + text.slice(cutEnd);
  }
  if (after.trim() === "") {
    return text.slice(0, pos).replace(/[ \t]+$/, "") + text.slice(end);
  }
  const head = text.slice(0, pos);
  const tail = text.slice(end).replace(/^[ \t]+/, "");
  const needsSpace = /\S$/.test(head) && /^[\w$]/.test(tail) && /[\w$]$/.test(head);
  const spaced = /[ \t]$/.test(head) || !needsSpace ? head : `${head} `;
  return spaced + tail;
}

export function deleteComments(text, comments) {
  const spans = new Map();
  for (const comment of comments) {
    const { pos, end } = comment.jsxContainer ?? comment;
    spans.set(pos, { pos, end });
  }
  let result = text;
  for (const { pos, end } of [...spans.values()].sort((first, second) => second.pos - first.pos)) {
    result = deleteOne(result, pos, end);
  }
  return result;
}
