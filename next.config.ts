import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Plain files, served by the call server's own web server: the server accepts no other web origin.
  output: "export",
  turbopack: {
    rules: {
      "*.css": { loaders: ["@tailwindcss/turbopack"], as: "*.css" },
    },
  },
};

export default nextConfig;
