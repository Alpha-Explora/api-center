import tsEslintPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";
import apicenter from "./scripts/comments/eslint-no-comments.mjs";

export default [
  {
    ignores: ["**/node_modules/**", "**/dist/**", "**/.next/**", "**/coverage/**", "**/next-env.d.ts", "**/*.d.ts.map", ".turbo/**", "apps/docs/out/**", "apps/docs/.source/**"],
  },
  {
    files: ["**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}"],
    languageOptions: {
      parser: tsParser,
      parserOptions: { ecmaVersion: "latest", sourceType: "module", ecmaFeatures: { jsx: true } },
    },
    linterOptions: { reportUnusedDisableDirectives: "off" },
    plugins: { apicenter, "@typescript-eslint": tsEslintPlugin },
    rules: { "apicenter/no-comments": "error" },
  },
];
