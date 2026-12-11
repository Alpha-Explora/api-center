#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { codeFiles, findComments, linesShed } from "./comments.mjs";

const args = process.argv.slice(2);
const json = args.includes("--json");
const byArea = args.includes("--by-area");
const paths = args.filter((arg) => !arg.startsWith("--"));

const areaOf = (file) => {
  const parts = file.split("/");
  return parts[0] === "apps" || parts[0] === "packages" ? `${parts[0]}/${parts[1]}` : parts[0];
};

const totals = { files: 0, filesWithProse: 0, prose: 0, proseLines: 0, linesShed: 0, directives: 0 };
const areas = new Map();
for (const file of codeFiles(paths)) {
  const text = readFileSync(file, "utf8");
  const comments = findComments(file, text);
  const prose = comments.filter((comment) => !comment.directive);
  const shed = linesShed(text, prose);
  const proseLines = prose.reduce((sum, comment) => sum + comment.endLine - comment.line + 1, 0);
  totals.files += 1;
  totals.filesWithProse += prose.length ? 1 : 0;
  totals.prose += prose.length;
  totals.proseLines += proseLines;
  totals.linesShed += shed;
  totals.directives += comments.length - prose.length;
  const area = areas.get(areaOf(file)) ?? { files: 0, prose: 0, linesShed: 0 };
  area.files += 1;
  area.prose += prose.length;
  area.linesShed += shed;
  areas.set(areaOf(file), area);
}

if (json) {
  console.log(JSON.stringify({ totals, areas: Object.fromEntries(areas) }, null, 2));
} else {
  console.log(`Code files: ${totals.files} (${totals.filesWithProse} with prose comments)`);
  console.log(`Prose comments: ${totals.prose} spanning ${totals.proseLines} lines`);
  console.log(`Lines a full deletion sheds: ${totals.linesShed}`);
  console.log(`Directives kept: ${totals.directives}`);
  if (byArea) {
    for (const [area, counts] of [...areas].sort((first, second) => second[1].linesShed - first[1].linesShed)) {
      console.log(`  ${area.padEnd(22)} ${String(counts.prose).padStart(5)} comments ${String(counts.linesShed).padStart(6)} lines`);
    }
  }
}
