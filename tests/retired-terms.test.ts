import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { retiredTerm } from '../app/glossary.ts'

// One name everywhere (GLOSSARY.md): what people read says "agent access", never a retired term.
// This reads the source, not the running app: string literals and JSX text in the console, every string the CLI
// prints, and the broker's error and API description texts. Code may keep the old names, so identifiers, SQL,
// API paths, import paths, JSON keys and comments are not user-facing and are skipped.

const root = fileURLToPath(new URL('..', import.meta.url))

const walk = (dir: string, ext: RegExp): string[] =>
  readdirSync(join(root, dir)).flatMap((n) => {
    const p = join(dir, n)
    if (n === 'node_modules' || n === 'dist' || n.startsWith('.')) return []
    return statSync(join(root, p)).isDirectory() ? walk(p, ext) : ext.test(n) ? [p] : []
  })

// Comments go first, keeping line numbers; a // inside a string (a URL) is kept.
function uncomment(src: string) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, (_c, pre: string) => pre)
    .replace(/\{\s*\/\*[\s\S]*?\*\/\s*\}/g, (c) => c.replace(/[^\n]/g, ' '))
}

// Strings a person never reads.
const notShown = (s: string) =>
  /^[\w.$-]+$/.test(s) || // an identifier, key or id: 'grant', 'grant_id', 'admin.grants'
  /(^|\s)\/[\w:-]|(^|[^\w])(admin|api|v1)\//.test(s) || // a path: '/admin/grants', 'admin/grants/'
  /\b(SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b[\s\S]*\b(FROM|INTO|SET|TABLE|WHERE|VALUES)\b/.test(
    s,
  ) || // SQL
  /^\.{0,2}\/|^@openpassword\//.test(s) // an import path

type Hit = { file: string; line: number; text: string }

function scan(file: string, src: string, pick: (line: string) => boolean = () => true): Hit[] {
  const hits: Hit[] = []
  const code = uncomment(src)
  const lineOf = (i: number) => code.slice(0, i).split('\n').length
  const check = (text: string, at: number) => {
    const t = text.replace(/\$\{[^}]*\}/g, ' ')
    const line = lineOf(at)
    if (retiredTerm.test(t) && !notShown(t.trim()) && pick(src.split('\n')[line - 1] ?? ''))
      hits.push({ file, line, text: t.trim().slice(0, 120) })
  }
  for (const m of code.matchAll(/'((?:[^'\\\n]|\\.)*)'|"((?:[^"\\\n]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g))
    check(m[1] ?? m[2] ?? m[3] ?? '', m.index!)
  // JSX text: between a tag's > and the next < or {, on .tsx files only. Code that happens to sit between a > and
  // a { (a type's members, an arrow function) has = or ; or lines that start with a key.
  if (file.endsWith('.tsx'))
    for (const m of code.matchAll(/(?<![=-])>([^<>{}]*[A-Za-z][^<>{}]*)(?=<|\{)/g))
      if (!/[=;]|^\s*[\w$]+\??:\s/m.test(m[1])) check(m[1], m.index!)
  return hits
}

// The broker's texts people read: errors, refusal reasons, entries of a refusal table (`code: [403, 'text']`, sent as
// the detail) and the API's descriptions.
export const shown = (line: string) =>
  /\b(fail|refuse|Error|endpoint)\(|\b(reason|description|summary|message)\s*:|^\s*[\w$]+:\s*\[\d{3},/.test(line)
export function retiredInSource(): Hit[] {
  const read = (f: string) => readFileSync(join(root, f), 'utf8')
  const console = walk('app', /\.tsx?$/).filter((f) => !f.endsWith('glossary.ts'))
  const cli = walk('packages/cli', /\.ts$/)
  const contract = walk('server', /\.ts$/)
  return [
    ...console.flatMap((f) => scan(f, read(f))),
    ...cli.flatMap((f) => scan(f, read(f))),
    ...contract.flatMap((f) =>
      f.endsWith('http-contract.ts') ? scan(f, read(f)) : scan(f, read(f), shown),
    ),
  ].map((h) => ({ ...h, file: relative('.', h.file) }))
}

test('no retired term (grant, grants, Access grants, Agent grant, fingerprint) reaches a user-facing string', () => {
  const hits = retiredInSource()
  assert.deepEqual(
    hits.map((h) => `${h.file}:${h.line}: ${h.text}`),
    [],
    'Say "agent access" or "passkey" instead; see GLOSSARY.md',
  )
})

test('the check finds a retired term in console text, a CLI line and a broker error', () => {
  const tsx =
    "export const A = () => (\n  <p>\n    Agent grants visible to you\n  </p>\n)\nconst b = 'No visible grants.'\n"
  assert.equal(scan('app/x.tsx', tsx).length, 2)
  assert.equal(
    scan(
      'packages/cli/x.ts',
      "console.log('Approve request', id, 'under Access grants at', origin)\n",
    ).length,
    1,
  )
  assert.equal(
    scan('server/x.ts', "  fail(403, 'Grant unavailable')\n", (l) => /fail\(/.test(l)).length,
    1,
  )
  // The broker's own filter: a failure call, and an entry of a refusal table, whose text is sent as the detail.
  assert.equal(scan('server/x.ts', "  fail(403, 'Grant unavailable')\n", shown).length, 1)
  assert.equal(scan('server/x.ts', "  x_unbound: [403, 'Needs a grant bound to a host'],\n", shown).length, 1)
  assert.equal(scan('server/x.ts', "  const limits = [403, 'grant']\n", shown).length, 0)
  // Not user-facing: identifiers, keys, API paths, SQL, comments, and other words.
  const quiet = [
    "if (modal === 'grant') x()",
    'const r = row.grant_id',
    "await request('admin/grants', body)",
    "await call('/admin/grants/' + id)",
    "run('UPDATE grants SET active=0 WHERE id=?', id)",
    '// grants are checked here',
    "const t = 'Read access granted.'",
    'const k = <dt>Key fingerprint</dt>',
    "throw Error('Recipient fingerprint does not match.')",
  ]
  // The sign-in meaning of fingerprint is retired: it is a passkey.
  assert.equal(scan('app/z.tsx', 'const b = <button>Sign in with fingerprint</button>\n').length, 1)
  assert.equal(scan('app/z.tsx', "setError('Fingerprint sign-in did not complete.')\n").length, 1)
  for (const q of quiet) assert.deepEqual(scan('app/y.tsx', q + '\n'), [], q)
})
