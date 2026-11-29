import { fileURLToPath } from 'node:url'
import { service } from './service.ts'
import { heldSocket, listen } from './listen.ts'
import { resolve } from 'node:path'
import { homedir } from 'node:os'
process.umask(0o077)
const dir = resolve(process.env.OPENPASSWORD_HOME || homedir() + '/.openpassword')
const held = heldSocket(process.env, process.pid)
// Engine processes inherit this environment and must not take the socket for theirs.
for (const name of ['LISTEN_PID', 'LISTEN_FDS', 'LISTEN_FDNAMES']) delete process.env[name]
const api = service(
  dir,
  process.env.OPENPASSWORD_WEB_ORIGIN || 'http://localhost:3000',
  undefined,
  undefined,
  true,
  { engineBin: fileURLToPath(new URL('../engine-bin/', import.meta.url)), held },
)
try {
  await listen(api, held, Number(process.env.OPENPASSWORD_PORT || 4141))
} catch (error) {
  await api.close()
  throw error
}
console.log(
  'OpenPassword broker is listening. Use openpassword setup-code on the host or setup-code --ssh from your laptop for first-time setup.',
)
process.on('SIGUSR2', () => api.getDecorator<() => void>('beginDrain')())
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => void api.close())
