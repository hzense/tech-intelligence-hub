import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { NextConfig } from 'next';
import { withWorkflow } from 'workflow/next';

const webRoot = dirname(fileURLToPath(import.meta.url));
const repositoryRoot = resolve(webRoot, '../..');
const seedTrace = ['../../data/seed/*.yaml', '../../data/taxonomy/taxonomy.yaml'];
const contentTrace = ['../../content/**/*', ...seedTrace];
const securityHeaders = [
  { key: 'Cross-Origin-Opener-Policy', value: 'same-origin' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'X-Frame-Options', value: 'DENY' },
];

export const nextConfig: NextConfig = {
  async headers() {
    return [
      { source: '/:path*', headers: securityHeaders },
      // These public assets have stable names, so keep revalidation bounded.
      // Live pages and APIs must still check publications on every request.
      ...['/hzense-logo.png', '/og.png'].map((source) => ({
        source,
        headers: [
          { key: 'Cache-Control', value: 'public, max-age=3600, must-revalidate' },
          { key: 'Vercel-CDN-Cache-Control', value: 'public, max-age=3600, must-revalidate' },
        ],
      })),
      ...['/admin/:path*', '/api/admin/:path*', '/api/auth/:path*'].map((source) => ({
        source,
        headers: [
          { key: 'Cache-Control', value: 'private, no-store' },
          { key: 'X-Robots-Tag', value: 'noindex, nofollow' },
          { key: 'Referrer-Policy', value: 'no-referrer' },
        ],
      })),
    ];
  },
  poweredByHeader: false,
  transpilePackages: ['@hzense/content'],
  outputFileTracingRoot: repositoryRoot,
  // Local credentials, originals, Workflow state and Docker tooling must never
  // become deployment artifacts, even if a future dynamic fs access is traced.
  outputFileTracingExcludes: {
    '/*': [
      '../../.hzense-local/**/*',
      './.hzense-local/**/*',
      '../../docker/local-import-parser/**/*',
      '../../compose.local.yml',
      '../../scripts/local-*.mjs',
    ],
  },
  outputFileTracingIncludes: {
    '/.well-known/workflow/v1/step': [
      './.generation-worker/worker.cjs',
      './.automation-worker/worker.cjs',
      ...contentTrace,
    ],
    '/api/admin/automation': ['./.automation-worker/worker.cjs', ...contentTrace],
    '/admin/sources': contentTrace,
    '/admin/source-registry': seedTrace,
    '/': contentTrace,
    '/insights': contentTrace,
    '/insights/[id]': contentTrace,
    '/persons': contentTrace,
    '/persons/[id]': contentTrace,
    '/radar': contentTrace,
    '/resources': contentTrace,
    '/resources/[id]': contentTrace,
    '/search': contentTrace,
    '/signals': contentTrace,
    '/signals/[id]': contentTrace,
    '/topics': contentTrace,
    '/topics/[id]': contentTrace,
    '/topics/[id]/editions/[edition]': contentTrace,
    '/sitemap.xml': contentTrace,
  },
};

export default withWorkflow(nextConfig);
