import test from 'node:test'
import assert from 'node:assert/strict'
import diagnostics from 'node:diagnostics_channel'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import config from '../next.config.ts'
import { service } from '../server/service.ts'

const map = readFileSync('ROUTES.md', 'utf8')

// The cells of each row of the table under a heading, without their backquotes.
function table(heading: string) {
  const section = map.split('\n## ' + heading + '\n')[1]?.split('\n## ')[0] ?? ''
  return section
    .split('\n')
    .filter((line) => line.startsWith('|'))
    .slice(2)
    .map((line) => line.slice(1, -1).split('|').map((cell) => cell.trim().replaceAll('`', '')))
}

test('ROUTES.md names every page, and files that exist', () => {
  const root = 'app/(console)'
  const pages = readdirSync(root, { recursive: true, encoding: 'utf8' })
    .filter((file) => /(^|\/)page\.tsx$/.test(file))
    .map((file) => '/' + file.replace(/\/?page\.tsx$/, ''))
  const rows = table('Pages')
  assert.deepEqual(rows.map(([path]) => path).sort(), pages.sort())
  for (const [path, view, backend] of rows) {
    assert.equal(view.split('<br>')[0], root + (path === '/' ? '' : path) + '/page.tsx')
    for (const file of [...view.split('<br>'), ...backend.split('<br>')]) assert.ok(existsSync(file), path + ' names ' + file)
  }
  const handlers = readdirSync('app', { recursive: true, encoding: 'utf8' })
    .filter((file) => /(^|\/)route\.ts$/.test(file))
    .map((file) => ['/' + file.replace(/\/?route\.ts$/, ''), 'app/' + file])
  // Pages outside the console have no shell; they are listed with the other routes.
  const outside = readdirSync('app', { recursive: true, encoding: 'utf8' })
    .filter((file) => /(^|\/)page\.tsx$/.test(file) && !file.startsWith('(console)'))
    .map((file) => ['/' + file.replace(/\/?page\.tsx$/, ''), 'app/' + file])
  handlers.push(...outside)
  assert.deepEqual(table('Other web routes').sort(), handlers.sort())
})

test('ROUTES.md names every redirect and forwarded path', async () => {
  const redirects = await config.redirects!()
  assert.deepEqual(table('Redirects').sort(), redirects.map((r) => [r.source, r.destination]).sort())
  const rewrites = (await config.rewrites!()) as { source: string; destination: string }[]
  // Everything is forwarded to one broker, so only the path it receives is compared.
  assert.deepEqual(
    table('Forwarded to the broker').sort(),
    rewrites.map((r) => [r.source, r.destination.replace(/^http:\/\/127\.0\.0\.1:\d+/, '')]).sort(),
  )
})

test('ROUTES.md names every broker endpoint and the file that registers it', async (t) => {
  const registered: string[] = []
  const watch = (message: unknown) =>
    (message as { fastify: FastifyInstance }).fastify.addHook('onRoute', (route) => {
      // The handler's file is the nearest server file on the stack that registers it.
      const file = new Error().stack!.match(/[/\\](server[/\\][\w-]+\.ts)/)![1].replace('\\', '/')
      for (const method of [route.method].flat()) if (method !== 'HEAD') registered.push([method, route.url, file].join(' '))
    })
  diagnostics.subscribe('fastify.initialization', watch)
  const dir = mkdtempSync(join(tmpdir(), 'routes-'))
  const api = service(join(dir, 'vault'), 'http://localhost:3000')
  t.after(async () => {
    diagnostics.unsubscribe('fastify.initialization', watch)
    await api.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await api.ready()
  assert.deepEqual(table('Broker endpoints').map((row) => row.join(' ')).sort(), registered.sort())
})
