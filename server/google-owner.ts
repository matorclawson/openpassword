// A Google sign-in client and the one owner address, both provided by the deployment through host settings. The client
// is read from its file at start and kept in memory; it is never written to the vault.
import { closeSync, constants, fstatSync, openSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, resolve } from 'node:path'
import { z } from 'zod'

export type GoogleOwnerSettings = { clientFile?: string; email?: string }
export type GoogleOwner = { email: string; client: string; secret: string }

// Addresses are compared exactly once ASCII capitals are lowercased: dots and plus suffixes count, and no other
// character is folded into a letter.
export const foldAddress = (value: string) => value.replace(/[A-Z]/g, (c) => c.toLowerCase())

// Enough of an address for its holder to recognise it, for a page anyone can open: the first letter of the name and of
// the domain, and the last label.
export function maskAddress(email: string) {
  const at = email.lastIndexOf('@')
  const domain = email.slice(at + 1)
  return email[0] + '•••@' + domain[0] + '•••' + domain.slice(domain.lastIndexOf('.'))
}

// Whether Google itself runs the mailbox, so that its verification speaks for whoever holds the address today. That is so
// for gmail.com, and for a Workspace account whose hosted domain (the `hd` claim) is the address's own domain. For any
// other address Google may have verified it once, for someone who no longer receives its mail.
export function googleRunsMailbox(email: string, hostedDomain: unknown) {
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return domain === 'gmail.com' || (typeof hostedDomain === 'string' && foldAddress(hostedDomain) === domain)
}

const address =
  /^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/

const clientShape = z
  .object({
    client_id: z.string().max(512).regex(/^\S+$/),
    client_secret: z.string().max(2048).regex(/^\S+$/),
  })
  .strict()
// The file as the Google console downloads it for a web application: the same two fields under `web`, beside others
// this broker does not use. A desktop client (`installed`) cannot serve a console and is not accepted.
const downloadedShape = z
  .object({ web: z.object(clientShape.shape) })
  .strict()
  .transform((file) => file.web)

export type ClientFile = { regular: boolean; links: number; mode: number; uid: number; gid: number }
// A private file belongs to the broker and grants nothing to group or others. systemd may instead hand a credential
// over as a root-owned file that an access list opens to the service user, which shows as group read for the root
// group. That form is accepted only for a file directly inside this service's credentials directory.
export function acceptableClientFile(file: ClientFile, uid: number | undefined, credential: boolean) {
  if (!file.regular || file.links !== 1) return false
  if ((uid === undefined || file.uid === uid) && (file.mode & 0o077) === 0) return true
  return credential && file.uid === 0 && file.gid === 0 && (file.mode & 0o037) === 0
}

const named = 'OPENPASSWORD_SIGNIN_GOOGLE_CLIENT_FILE'

function readClientFile(path: string, credentials: string | undefined) {
  if (!isAbsolute(path)) throw Error(named + ' must be an absolute path')
  const credential = !!credentials && dirname(resolve(path)) === resolve(credentials)
  let fd: number
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  } catch (error) {
    throw Error(
      named +
        ' cannot be opened as a regular file; a symbolic link is refused (' +
        (error as NodeJS.ErrnoException).code +
        ')',
    )
  }
  try {
    const file = fstatSync(fd)
    const facts = {
      regular: file.isFile(),
      links: file.nlink,
      mode: file.mode,
      uid: file.uid,
      gid: file.gid,
    }
    if (!acceptableClientFile(facts, process.getuid?.(), credential))
      throw Error(
        named +
          ' must be a private regular file owned by the broker, with no access for group or others, or a systemd credential',
      )
    return readFileSync(fd, 'utf8')
  } finally {
    closeSync(fd)
  }
}

// Both settings absent leaves sign-in as it is. Anything incomplete or unsound stops the broker from starting.
export function googleOwner(
  settings: GoogleOwnerSettings,
  credentials: string | undefined,
): GoogleOwner | undefined {
  const { clientFile, email } = settings
  if (clientFile === undefined && email === undefined) return undefined
  if (clientFile === undefined || email === undefined)
    throw Error('Set both ' + named + ' and OPENPASSWORD_OWNER_GOOGLE_EMAIL, or neither')
  const folded = foldAddress(email)
  if (folded.length > 254 || !address.test(folded))
    throw Error('OPENPASSWORD_OWNER_GOOGLE_EMAIL must be one email address, such as owner@example.com')
  const text = readClientFile(clientFile, credentials)
  // A parser's message can quote the file, so none of it is passed on.
  let client: z.infer<typeof clientShape>
  try {
    client = z.union([clientShape, downloadedShape]).parse(JSON.parse(text))
  } catch {
    throw Error(
      named +
        ' must hold the web client file as the Google console downloads it, or a JSON object with exactly the text fields client_id and client_secret',
    )
  }
  return { email: folded, client: client.client_id, secret: client.client_secret }
}
