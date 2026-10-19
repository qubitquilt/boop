// Workspace-wide ESLint for packages/* (typescript-eslint). The Next.js apps
// lint through their own .eslintrc.json (next/core-web-vitals) — see BOOP-34 D3.
// The runner lints through this config as well.
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/", "**/dist/", "**/.next/", "**/.turbo/"] },
  ...tseslint.configs.recommended,
  {
    files: ["packages/**/*.ts?(x)", "apps/runner/**/*.ts"],
    rules: {
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["packages/ui/src/**/*.stories.tsx"],
    rules: {
      // Stories intentionally use placeholder callbacks/handlers.
      "@typescript-eslint/no-empty-function": "off",
    },
  },
);
