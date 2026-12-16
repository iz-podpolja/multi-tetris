import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  transpilePackages: ['three'],
  cacheComponents: true,
  partialPrefetching: true,
};

export default nextConfig;
