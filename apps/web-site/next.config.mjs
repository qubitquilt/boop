/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deployable bundle: node apps/web-site/.next/standalone/apps/web-site/server.js
  // (same convention as web-admin/web-tenant, BOOP-277 D5).
  output: "standalone",
};

export default nextConfig;
