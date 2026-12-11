#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { codeFiles, groupComments, proseComments } from "./comments.mjs";

const paths = process.argv.slice(2);
if (!paths.length) {
  console.error("Usage: node scripts/comments/list-comments.mjs <path>...");
  process.exit(2);
}

const squash = (raw) => raw
  .split("\n")
  .map((line) => line.trim().replace(/^(\/\*\*?|\*\/|\*(?!\/)|\/\/)\s?/, "").replace(/\*\/$/, "").trim())
  .filter(Boolean)
  .join(" ");

for (const file of codeFiles(paths)) {
  const text = readFileSync(file, "utf8");
  const comments = proseComments(file, text);
  if (!comments.length) continue;
  const lines = text.split("\n");
  console.log(`## ${file}`);
  for (const group of groupComments(text, comments)) {
    const last = group.at(-1);
    const next = lines.slice(last.endLine).find((line) => line.trim() !== "")?.trim() ?? "";
    console.log(`${group[0].line}: ${group.map((comment) => squash(comment.raw)).join(" ")}`);
    console.log(`    > ${next.slice(0, 140)}`);
  }
}
