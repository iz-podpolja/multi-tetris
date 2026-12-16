import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: ['three'],
  experimental: {
    dynamicIO: true,
  }
  /* config options here */
};

export default nextConfig;
