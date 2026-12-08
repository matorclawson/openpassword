import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

// scripts/client.ts bundles the CLI with esbuild, mapping '@openpassword/client' to its source file. esbuild applies
// that alias to subpaths too ('@openpassword/client/x' becomes 'index.ts/x'), so each subpath the CLI imports needs
// its own entry ahead of it, or the bundle, and with it `npm run build`, fails.
test('every @openpassword/client subpath the CLI imports has its own bundle alias', () => {
  const cli = readdirSync('packages/cli').filter((f) => f.endsWith('.ts'))
  const used = new Set(
    cli.flatMap((f) =>
      [
        ...readFileSync(join('packages/cli', f), 'utf8').matchAll(
          /['"]@openpassword\/client\/([\w-]+)['"]/g,
        ),
      ].map((m) => m[1]),
    ),
  )
  const bundler = readFileSync('scripts/client.ts', 'utf8')
  assert.ok(used.size > 0)
  for (const sub of used)
    assert.match(
      bundler,
      new RegExp(`'@openpassword/client/${sub}': resolve\\('packages/client/${sub}\\.ts'\\)`),
      sub,
    )
})
