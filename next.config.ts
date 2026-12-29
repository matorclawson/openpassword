import type { NextConfig } from 'next'
const config: NextConfig = {
  poweredByHeader: false,
  devIndicators: false,
  // A release sets OPENPASSWORD_BUILD_ID to its commit so two builds of that commit match.
  generateBuildId: () => process.env.OPENPASSWORD_BUILD_ID || null,
  // The console forwards /v1 and /api to the broker; an image call is allowed 180 seconds there (default 30).
  experimental: { proxyTimeout: 200000 },
  async redirects() {
    // Each page's address is its place in the navigation; the addresses used before still arrive (the browser keeps
    // the #fragment).
    return Object.entries({
      '/grants': '/agents',
      '/agent-access': '/agents',
      '/consumption': '/activity/usage',
      '/workspace': '/settings',
      '/team': '/settings/team',
      '/updates': '/settings/updates',
      '/private-vault': '/vault',
      '/vault/private': '/vault',
      '/connections': '/vault',
      '/integrations': '/vault',
    }).map(([source, destination]) => ({ source, destination, permanent: true }))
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
        '/oidc/:path*',
        '/.well-known/openid-configuration',
        '/.well-known/openpassword-jwks.json',
        '/.well-known/openpassword-delegation-keys.json',
      ].map((source) => ({
        source,
        destination: 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + source,
      })),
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
