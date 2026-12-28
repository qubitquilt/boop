/** @type {import('next').NextConfig} */

// BOOP-36 D4: same-origin proxy. /api/* and /auth/* are
// rewritten to the receiver so the boop_admin_session cookie
// is same-origin for both the middleware (which verifies it)
// and the browser fetches (which ride it). Prod keeps one
// origin behind Traefik; local dev points BOOP_API_PROXY_URL
// at the receiver (default :8080).
const receiverURL = process.env.BOOP_API_PROXY_URL ?? "http://boop-receiver:8080"  // cluster default; local dev overrides via .env.local (see docs/development.md); NOSONAR: in-cluster plain HTTP behind Traefik

const nextConfig = {
  output: "standalone",
  transpilePackages: ["@boop/ui", "@boop/api-client"],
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
      { source: "/api/:path*", destination: `${receiverURL}/api/:path*` },
      { source: "/auth/:path*", destination: `${receiverURL}/auth/:path*` },
    ];
  },
};

export default nextConfig;
