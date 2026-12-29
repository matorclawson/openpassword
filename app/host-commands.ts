// The commands the Computers panel gives the owner to paste on a new computer, kept apart from the page so that the
// shell test runs the very text the page shows.
//
// Install option C (ruled): one paste, with this release's digests filled in. Two digests, because the installer is run
// as well as the command it installs, and both come from this server:
// - the installer is checked against its digest before it runs, so a substituted installer cannot skip the pin;
// - the installer then refuses any command bundle but the one pinned by the second digest.
// Both are this server's claim; the GitHub release notes carry the same two, so the owner can compare them once.
//
// The install runs in a subshell whose exit removes the downloaded installer, whether a step failed or not. Each step
// is chained, so a failed download, a wrong installer or a refused bundle stops the block before anything else runs.
// The digest check uses Node, which the command needs anyway, rather than shasum or sha256sum, one of which may be absent.

export type Digests = { installer: string; cli: string }

// The bridge socket sits in the command's own state folder, which differs between systems, so the command says where.
// `host connect` creates it private to this account, so the block runs as it stands on a fresh computer. Agents on the
// computer need these same two settings.
const socket = '"$(openpassword host socket-path)"'

const check =
  'node -e \'const [f, h] = process.argv.slice(1); if (require("crypto").createHash("sha256").update(require("fs").readFileSync(f)).digest("hex") !== h) { console.error("This installer is not the one OpenPassword released; nothing was installed."); process.exit(1) }\''

export const installCommands = (origin: string, d: Digests) =>
  [
    '(installer=$(mktemp) && trap \'rm -f "$installer"\' EXIT &&',
    'curl -fsS ' + origin + '/update-client.sh -o "$installer" &&',
    check + ' "$installer" ' + d.installer + ' &&',
    'OPENPASSWORD_BROKER=' + origin + ' OPENPASSWORD_CLI_SHA256=' + d.cli + ' sh "$installer") &&',
  ].join('\n')

export const hostCommands = (origin: string, d: Digests) =>
  [
    installCommands(origin, d),
    'export PATH="$HOME/.local/bin:$PATH" &&',
    'export OPENPASSWORD_BROKER=' + origin + ' &&',
    'export OPENPASSWORD_HOST_SOCKET=' + socket + ' &&',
    'openpassword host connect && openpassword host serve',
  ].join('\n')

// The release whose notes carry the same digests; tags are named v<version>.
export const releasePage = (version: string) =>
  'https://github.com/rodriveracom/openpassword/releases/tag/v' + version

const hex = /^[0-9a-f]{64}$/
// Both digests as served, or null when either cannot be read: then the panel offers no block.
export async function servedDigests(get: (path: string) => Promise<string>): Promise<Digests | null> {
  const [installer, cli] = (await Promise.all([get('/update-client.sha256'), get('/openpassword-cli.sha256')])).map((t) =>
    t.trim(),
  )
  return hex.test(installer) && hex.test(cli) ? { installer, cli } : null
}
