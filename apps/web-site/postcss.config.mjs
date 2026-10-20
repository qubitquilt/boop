/**
 * PostCSS — Tailwind CSS v4.
 *
 * The plugin lives in its own package from Tailwind v4 on: the
 * `tailwindcss` package no longer ships a PostCSS plugin.
 *
 * Next.js picks this up from the app directory. Each of the three
 * surfaces has its own copy because each is its own Next.js project —
 * they share the workspace, not the build.
 */

export default {
  plugins: {
    "@tailwindcss/postcss": {},
  },
};
