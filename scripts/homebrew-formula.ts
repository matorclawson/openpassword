// Writes the Homebrew formula for a published CLI, after checking the release's signature over it with the release key
// you name, and that the signed CLI says it is that version. The key holder puts the output in the tap. Needs Node 24, this checkout and `gh`; no npm install.
//
//   node scripts/homebrew-formula.ts VERSION release-public.pem > openpassword.rb
import { execFileSync } from 'node:child_process'
import { createHash, createPublicKey, type KeyObject } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { signedBy } from '../server/release-manifest.ts'
import { repository } from '../server/updates.ts'

export const formula = (version: string, sha256: string) => `class Openpassword < Formula
  desc "Command-line client for an OpenPassword server"
  homepage "https://github.com/${repository}"
  url "https://github.com/${repository}/releases/download/v${version}/openpassword-cli-v${version}.cjs"
  sha256 "${sha256}"
  license "AGPL-3.0-only"

  depends_on "node"

  def install
    bin.install "openpassword-cli-v${version}.cjs" => "openpassword"
  end

  test do
    assert_match "OpenPassword CLI ${version}", shell_output("#{bin}/openpassword version")
  end
end
`

export function published(version: string, key: KeyObject, gh: (args: string[]) => string) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('VERSION is three numbers, such as 0.5.15')
  const name = `openpassword-cli-v${version}`
  const dir = mkdtempSync(join(tmpdir(), 'op-formula-'))
  try {
    gh(['release', 'download', 'v' + version, '--repo', repository, '--dir', dir, '--pattern', name + '.cjs', '--pattern', name + '.sig'])
    const cli = readFileSync(join(dir, name + '.cjs'))
    if (!signedBy(key, cli, readFileSync(join(dir, name + '.sig')).toString('base64')))
      throw Error('The release key did not sign this CLI; no formula was written')
    // The version is read from the signed bytes: a tag or a file name could put another release's CLI under it.
    if (!cli.includes(`OpenPassword CLI ${version} `))
      throw Error('The signed CLI is not version ' + version + '; no formula was written')
    return formula(version, createHash('sha256').update(cli).digest('hex'))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.filename === resolve(process.argv[1])) {
  const [version, publicKey] = process.argv.slice(2)
  if (!version || !publicKey) throw Error('Usage: node scripts/homebrew-formula.ts VERSION release-public.pem')
  const gh = (args: string[]) => execFileSync('gh', args, { encoding: 'utf8' })
  process.stdout.write(published(version, createPublicKey(readFileSync(publicKey)), gh))
}
