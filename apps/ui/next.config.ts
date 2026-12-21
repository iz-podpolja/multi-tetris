import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  agentRules: false,
  distDir: process.env.NEXT_DIST_DIR || '.next',
  experimental: {
    agentUpgrade: false,
  },
  transpilePackages: ['three', 'game-logic', 'effect'],
  cacheComponents: true,
  partialPrefetching: true,
};

export default nextConfig;
