import js from "@eslint/js";
import eslintConfigPrettier from "eslint-config-prettier";
import globals from "globals";
import tsEslintPlugin from "@typescript-eslint/eslint-plugin";
import tsParser from "@typescript-eslint/parser";

const SOURCE_DIRS = [
  "apps/gateway/src",
  "apps/payments/src",
  "apps/webhooks/src",
  "apps/email/src",
  "apps/sms/src",
  "apps/otp/src",
  "apps/geo/src",
  "apps/gauth/src",
  "packages/runtime/src",
  "packages/sdk/src",
  "packages/contracts/src",
];

const sharedRules = {
  ...eslintConfigPrettier.rules,
  "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" }],
  "@typescript-eslint/explicit-function-return-type": "off",
  "@typescript-eslint/explicit-module-boundary-types": "off",
  "@typescript-eslint/no-explicit-any": "warn",
  "no-console": "off",
};

export default [
  {
    ignores: ["**/node_modules/**", "**/dist/**", "coverage/**", "**/*.d.ts"],
  },
  {
    files: SOURCE_DIRS.map((dir) => `${dir}/**/*.ts`),
    languageOptions: {
      parser: tsParser,
      parserOptions: { sourceType: "module" },
      globals: { ...globals.node },
    },
    plugins: { "@typescript-eslint": tsEslintPlugin },
    rules: {
      ...js.configs.recommended.rules,
      "no-undef": "off",
      "no-redeclare": "off",
      "no-unused-vars": "off",
      "no-dupe-class-members": "off",
      ...tsEslintPlugin.configs.recommended.rules,
      ...sharedRules,
    },
  },
  {
    files: SOURCE_DIRS.flatMap((dir) => [`${dir}/**/*.js`, `${dir}/**/*.cjs`]),
    languageOptions: {
      parser: tsParser,
      sourceType: "commonjs",
      globals: { ...globals.node },
    },
    plugins: { "@typescript-eslint": tsEslintPlugin },
    rules: {
      ...js.configs.recommended.rules,
      ...sharedRules,
      "no-unused-vars": "off",
    },
  },
];
