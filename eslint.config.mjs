// Workspace-wide ESLint for packages/* (typescript-eslint). The Next.js apps
// lint through their own .eslintrc.json (next/core-web-vitals) — see BOOP-277 D3.
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/node_modules/", "**/dist/", "**/.next/", "**/.turbo/", "**/storybook-static/"] },
  ...tseslint.configs.recommended,
  {
    files: ["packages/**/*.ts?(x)"],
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
