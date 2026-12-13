// The keeper as a running program: it asks the broker for the signed list, hands it to the rules in keeper.ts, ends what
// is due, and reports. It only calls out, and signs each call with the host's own enrolled key, as the host bridge does.
import { createHash, createPrivateKey, randomBytes, sign, type KeyObject } from 'node:crypto'
import type { HostDriver } from './driver.ts'
import { keeper, type Answer, type ReportBody } from './keeper.ts'
import { pinnedKey } from './snapshot.ts'

const hash = (x: string | Uint8Array) => createHash('sha256').update(x).digest('hex')

export type KeeperSettings = {
  origin: string
  // The enrolled host: its id and its private key (PKCS#8 PEM), from `openpassword host connect`.
  hostId: string
  hostKey: string
  // The target's list key, as the owner pinned it on this host (base64url, 43 letters).
  listKey: string
  // Seconds between turns. The broker counts a host unavailable after 60 seconds without a poll.
  every?: number
  log?: (line: string) => void
  fetch?: typeof fetch
}

// The proof the broker checks in server/hosts.ts: the host signs the origin, method, path, bearer and body of this call.
export function proofFor(origin: string, hostId: string, key: KeyObject, path: string, body: string) {
  const time = String(Date.now()),
    nonce = randomBytes(16).toString('base64url')
  const fingerprint = hash(JSON.stringify([origin, 'POST', path, hash(''), hash(body)]))
  const signature = sign(null, Buffer.from(['OpenPassword.host.1', hostId, time, nonce, fingerprint].join('.')), key)
  return [hostId, time, nonce, signature.toString('base64url')].join('.')
}

export function keeperClient(settings: KeeperSettings) {
  const origin = new URL(settings.origin).origin
  const key = createPrivateKey(settings.hostKey)
  const call = settings.fetch ?? fetch
  async function post(path: string, value: object): Promise<{ status: number; body: any }> {
    const body = JSON.stringify(value)
    const r = await call(origin + path, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        'Content-Type': 'application/json',
        'OpenPassword-Protocol-Version': '1',
        'OpenPassword-Host': proofFor(origin, settings.hostId, key, path, body),
      },
      body,
    })
    const text = await r.text()
    let parsed: any = null
    try {
      parsed = text ? JSON.parse(text) : null
    } catch {
      parsed = null
    }
    return { status: r.status, body: parsed }
  }
  return {
    poll: (seen: number) => post('/v1/ssh/keeper/poll', { seen }),
    report: async (b: ReportBody): Promise<Answer> => {
      const r = await post('/v1/ssh/keeper/report', b)
      return { status: r.status, code: r.body?.code ?? null }
    },
  }
}

// One turn: read a list and act on it, end what is due, report. A failure of the broker or the network is logged and the
// turn goes on, because the timers and the keeper's own clock still end leases without it.
export function keeperLoop(host: HostDriver, settings: KeeperSettings) {
  const log = settings.log ?? ((line: string) => console.error(line))
  const rules = keeper(host, { hostId: settings.hostId, key: pinnedKey(settings.listKey) })
  const client = keeperClient(settings)
  let started = false
  async function turn() {
    if (!started) {
      await rules.start()
      started = true
    }
    try {
      const asked = await rules.begin()
      const answer = await client.poll(asked.seen)
      if (answer.status !== 200) log('keeper: poll refused ' + answer.status + ' ' + (answer.body?.code ?? ''))
      else {
        const applied = await rules.apply(answer.body, asked)
        if (!applied.accepted) log('keeper: list not taken (' + applied.reason + ')')
        else if (applied.failed.length) log('keeper: work to try again for ' + applied.failed.length + ' lease(s)')
      }
    } catch (error) {
      log('keeper: poll failed: ' + (error as Error).message)
    }
    await rules.tick()
    try {
      await rules.report(client.report)
    } catch (error) {
      log('keeper: report failed: ' + (error as Error).message)
    }
    await host.progress()
  }
  async function forever(signal?: AbortSignal) {
    const every = (settings.every ?? 15) * 1000
    while (!signal?.aborted) {
      await turn()
      await host.sleep(every)
    }
  }
  return { turn, forever, ignored: rules.ignored }
}
