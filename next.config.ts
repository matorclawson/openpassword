import type { NextConfig } from 'next'
const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  // A release sets OPENPASSWORD_BUILD_ID to its commit so two builds of that commit match.
  generateBuildId: () => process.env.OPENPASSWORD_BUILD_ID || null,
  // The page is called Agent access (GLOSSARY.md); old links to /grants still arrive there. The browser keeps
  // the #fragment across the redirect, so /grants#<id> opens the same entry.
  // The console forwards /v1 and /api to the broker; an image call is allowed 180 seconds there (default 30).
  experimental: { proxyTimeout: 200000 },
  async redirects() {
    return [{ source: '/grants', destination: '/agent-access', permanent: true }]
  },
  async rewrites() {
    return [
      {
        source: '/v1/:path*',
        destination: 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + '/v1/:path*',
      },
      {
        source: '/api/:path*',
        destination: 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + '/:path*',
      },
      ...[
        '/hooks/:id',
        '/delegate',
        '/delegate/confirm',
        '/delegate/exchange',
        '/delegate/status',
        '/.well-known/openpassword-jwks.json',
        '/.well-known/openpassword-delegation-keys.json',
      ].map((source) => ({
        source,
        destination: 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + source,
      })),
      ...['/device', '/approvals/:id'].map((source) => ({ source, destination: '/' })),
    ]
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Referrer-Policy', value: 'no-referrer' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
        ],
      },
    ]
  },
}
export default config
