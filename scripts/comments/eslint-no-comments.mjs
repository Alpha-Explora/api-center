import path from "node:path";
import { isDirective } from "./comments.mjs";

export const noComments = {
  meta: {
    type: "suggestion",
    docs: { description: "Disallow prose comments: say it in code, or record the decision in an ADR (ADR-0011)." },
    messages: {
      prose: "Prose comment. Say it in a name, a type or a test, or move the decision into an ADR (see .claude/skills/delete-comment).",
    },
    schema: [],
  },
  create(context) {
    const file = path.relative(context.cwd, context.filename).replaceAll("\\", "/");
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          if (comment.type === "Shebang") continue;
          const jsdoc = comment.type === "Block" && comment.value.startsWith("*") && comment.value.length > 1;
          const body = jsdoc ? comment.value.slice(1) : comment.value;
          if (isDirective({ file, body, jsdoc })) continue;
          context.report({ loc: comment.loc, messageId: "prose" });
        }
      },
    };
  },
};

export default { rules: { "no-comments": noComments } };
