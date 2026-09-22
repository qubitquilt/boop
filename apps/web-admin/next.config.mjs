/** @type {import('next').NextConfig} */
const nextConfig = {
  // Deployable bundle: node apps/web-admin/.next/standalone/apps/web-admin/server.js (BOOP-277 D5).
  output: "standalone",
  transpilePackages: ["@boop/ui"],
};

export default nextConfig;
