/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deployable bundle: node apps/web-site/.next/standalone/apps/web-site/server.js
  // (same convention as web-admin/web-tenant, BOOP-34 D5).
  output: "standalone",
  async headers() {
    return [
      {
        // install.sh floats on the GitHub latest release, so a short
        // cache keeps a bad script push from sticking on clients.
        source: "/install.sh",
        headers: [{ key: "Cache-Control", value: "public, max-age=300" }],
      },
    ];
  },
};

export default nextConfig;
