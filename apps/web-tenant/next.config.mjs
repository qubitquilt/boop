/** @type {import('next').NextConfig} */
const receiverURL = process.env.BOOP_RECEIVER_URL ?? "http://boop-receiver:8080"  // cluster default; local dev overrides via .env.local (see docs/development.md); NOSONAR: in-cluster plain HTTP behind Traefik

const nextConfig = {
  // Deployable bundle: node apps/web-tenant/.next/standalone/apps/web-tenant/server.js (BOOP-34 D5).
  output: "standalone",
  transpilePackages: ["@boop/ui", "@boop/api-client"],
  // BOOP-37 D1: same-origin proxy — /api/* and /auth/*
  // rewrite to the receiver, so the browser rides one
  // origin and the boop_session cookie stays first-party.
  // middleware.ts verifies the JWT locally (D2); the proxy
  // is what keeps the cookie jar coherent.
  async headers() {
    return [
      {
        source: "/(.*)",
        headers: [
          { key: "X-Content-Type-Options", value: "nosniff" },
          { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
        ],
      },
      {
        source: "/sw.js",
        headers: [
          { key: "Content-Type", value: "application/javascript; charset=utf-8" },
          { key: "Cache-Control", value: "no-cache, no-store, must-revalidate" },
          { key: "Content-Security-Policy", value: "default-src 'self'; script-src 'self'" },
          { key: "Service-Worker-Allowed", value: "/" },
        ],
      },
      {
        source: "/manifest.webmanifest",
        headers: [
          { key: "Cache-Control", value: "public, max-age=0, must-revalidate" },
        ],
      },
    ];
  },
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${receiverURL}/api/:path*`,
      },
      {
        source: "/auth/:path*",
        destination: `${receiverURL}/auth/:path*`,
      },
    ];
  },
};

export default nextConfig;
