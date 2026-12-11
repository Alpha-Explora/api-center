#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { codeFiles, deleteComments, groupComments, proseComments } from "./comments.mjs";

const args = process.argv.slice(2);
const everything = args.includes("--all");
const targets = args.filter((arg) => !arg.startsWith("--"));
if (!targets.length) {
  console.error("Usage: node scripts/comments/delete-comments.mjs <file:line>... | --all <path>...");
  process.exit(2);
}

const wanted = new Map();
if (everything) {
  for (const file of codeFiles(targets)) wanted.set(file, null);
} else {
  for (const target of targets) {
    const match = target.match(/^(.*):(\d+)$/);
    if (!match) throw new Error(`Expected file:line, got ${target}`);
    const [, file, line] = match;
    const lines = wanted.get(file) ?? new Set();
    lines.add(Number(line));
    wanted.set(file, lines);
  }
}

let deleted = 0;
let changed = 0;
for (const [file, lines] of wanted) {
  const text = readFileSync(file, "utf8");
  const groups = groupComments(text, proseComments(file, text)).filter((group) => !lines || lines.has(group[0].line));
  if (lines) {
    const missing = [...lines].filter((line) => !groups.some((group) => group[0].line === line));
    if (missing.length) throw new Error(`${file}: no prose comment starts on line ${missing.join(", ")}`);
  }
  const comments = groups.flat();
  if (!comments.length) continue;
  writeFileSync(file, deleteComments(text, comments));
  deleted += comments.length;
  changed += 1;
}
console.log(`Deleted ${deleted} comments in ${changed} files`);
