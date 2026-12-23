import path from 'node:path';
import type { NextConfig } from 'next';

const root = path.join(import.meta.dirname, '..');

const config: NextConfig = {
  output: 'standalone',
  outputFileTracingRoot: root,
  turbopack: { root },
  // The browser only talks to this site, so the login cookie needs no cross-site rules.
  async rewrites() {
    const backend = process.env.BACKEND_URL ?? 'http://127.0.0.1:4000';
    return [{ source: '/api/:path*', destination: `${backend}/api/:path*` }];
  },
};

export default config;
