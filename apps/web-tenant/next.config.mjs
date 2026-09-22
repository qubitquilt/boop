/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deployable bundle: node apps/web-tenant/.next/standalone/apps/web-tenant/server.js (BOOP-277 D5).
  output: "standalone",
  transpilePackages: ["@boop/ui"],
};

export default nextConfig;
