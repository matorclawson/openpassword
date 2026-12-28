'use client'
// Settings → Updates: the running release against the latest one, its notes, and the Upgrade button. The upgrade itself is
// done by a root unit that checks everything again (server/updates.ts, deploy/upgrade-apply.ts); this page asks and reports.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { CopyableValue } from './copyable'
import { inOrder, releaseKey, stillPending } from './updates-state'

type Request = (path: string, body?: unknown, method?: string) => Promise<any>
type Check = {
  running: string | null
  updatable: boolean
  latest: {
    version: string
    commit: string | null
    sha256: string | null
    notes: string
    url: string
    published: string
    signed: boolean
    installable: boolean
    blocked: string | null
  } | null
  newer: boolean
  problem: string
  last: Outcome | null
  history?: Outcome[]
  previous?: string | null
  busy: boolean
}
type Outcome = {
  state: string
  version?: string | null
  from?: string
  signed?: boolean
  code?: string
  message?: string
  at?: string
}
const states: Record<string, string> = {
  installing: 'Installing',
  installed: 'Installed',
  failed: 'Failed (rolled back if the new release did not pass its checks)',
  rejected: 'Refused before installing',
}
const reasons: Record<string, string> = {
  digest: 'the archive did not match its digest',
  signature: 'the signature did not verify against the trust key',
  unsigned: 'the release has no signature and a trust key is installed',
  no_trust_key: 'no release trust key is installed on this server',
  not_newer: 'that version is not newer than the one running',
  malformed: 'the request was not in the expected form',
  path: 'the staged file was not a plain file',
  trust: 'the trust key file is not protected',
  installer: 'the installer stopped',
  error: 'an unexpected error',
}

function Line({ of }: { of: Outcome }) {
  return (
    <>
      {states[of.state] ?? of.state}
      {of.version ? ' · v' + of.version : ''}
      {of.from ? ' from v' + of.from : ''}
      {of.signed === false ? ' · unsigned' : ''}
      {of.code ? ' · ' + (reasons[of.code] ?? of.code) : ''}
      {of.at ? ' · ' + of.at.slice(0, 16).replace('T', ' ') + ' UTC' : ''}
      {of.state === 'failed' && of.message ? <small> · {of.message}</small> : null}
    </>
  )
}

export function UpdatesPanel({ request, owner }: { request: Request; owner: boolean }) {
  const [check, setCheck] = useState<Check>()
  const [problem, setProblem] = useState('')
  // The last read got no answer from the broker, as during the restart an upgrade makes.
  const [away, setAway] = useState(false)
  // The release the owner started to confirm, not merely that something is being confirmed.
  const [confirmed, setConfirmed] = useState('')
  const [asking, setAsking] = useState(false)
  // The number of the last read started when an upgrade was accepted, until a later read has answered.
  const [pending, setPending] = useState<number | null>(null)
  const reads = useRef(0)
  const newest = useMemo(() => inOrder(), [])
  const read = useCallback(
    (fresh = false) => {
      const started = ++reads.current
      return request('admin/updates' + (fresh ? '?refresh=1' : '')).then(
        (c: Check) => {
          if (!newest(started)) return
          setCheck(c)
          setProblem('')
          setAway(false)
          setPending((acceptedAt) => stillPending(acceptedAt, started))
        },
        // While the service restarts for an upgrade the console cannot answer for a moment.
        (e: Error & { away?: boolean }) => {
          if (!newest(started)) return
          setProblem(e.message)
          setAway(!!e.away)
        },
      )
    },
    [request, newest],
  )
  useEffect(() => {
    if (!owner) return
    void read()
  }, [read, owner])
  // While an upgrade waits or runs, look again every few seconds.
  useEffect(() => {
    if (!owner || !(check?.busy || asking || pending !== null || away)) return
    const timer = setInterval(() => void read(), 4000)
    return () => clearInterval(timer)
  }, [owner, check?.busy, asking, pending, away, read])
  const heading = (
    <div className="heading">
      <div>
        <h1>Updates</h1>
        <p>The version this workspace runs and the latest release.</p>
      </div>
      {check && (
        <button type="button" onClick={() => void read(true)}>
          Check again
        </button>
      )}
    </div>
  )
  if (!owner)
    return (
      <>
        {heading}
        <p role="status">Only an owner can see and start upgrades.</p>
      </>
    )
  // An upgrade restarts the service: silence then is expected, and is not an alarm.
  const restarting = away && (asking || pending !== null || !!check?.busy || check?.last?.state === 'installing')
  const trouble = restarting ? (
    <p role="status">Restarting — reconnecting…</p>
  ) : (
    problem && <p role={away ? 'status' : 'alert'}>{problem}</p>
  )
  if (!check)
    return (
      <>
        {heading}
        {trouble || <p role="status">Looking for updates…</p>}
      </>
    )
  const latest = check.latest
  // A refresh that changes the release closes the confirmation: what is confirmed is what was on screen.
  const confirming = !!latest && confirmed === releaseKey(latest)
  async function upgrade() {
    if (!latest) return
    setAsking(true)
    setProblem('')
    setAway(false)
    try {
      // What was shown is named back, so a release published again under the same version is not installed unseen.
      await request('admin/updates/upgrade', {
        version: latest.version,
        commit: latest.commit,
        sha256: latest.sha256,
      })
      setConfirmed('')
      setPending(reads.current)
      await read(true)
    } catch (e) {
      setProblem((e as Error).message)
    } finally {
      setAsking(false)
    }
  }
  const last = check.last
  // The newest entry is the last upgrade, shown above; while one installs, every entry is earlier.
  const earlier = (check.history ?? []).filter((o) => o.at !== last?.at)
  return (
    <>
      {heading}
      <section className="updates card" aria-label="Updates">
        {trouble}
        {check.problem && <p role="status">{check.problem}</p>}
        <dl className="versions">
          <dt>Running</dt>
          <dd>{check.running ? 'v' + check.running : 'unknown'}</dd>
          <dt>Latest</dt>
          <dd>
            {latest ? 'v' + latest.version : 'not known'}
            {latest && latest.published ? (
              <small> · published {latest.published.slice(0, 10)}</small>
            ) : null}
          </dd>
        </dl>
        {!check.updatable && (
          <p>This installation cannot be upgraded from here: it is not a packaged Linux install.</p>
        )}
        {latest && !check.newer && <p>You are on the latest release.</p>}
        {latest && check.newer && (
          <>
            <p>
              {latest.installable && (
                <span className={latest.signed ? 'pill ok' : 'pill warn'}>
                  {latest.signed ? 'Signed' : 'Unsigned'}
                </span>
              )}{' '}
              <a href={latest.url} target="_blank" rel="noreferrer noopener">
                Release page
              </a>
            </p>
            <details open>
              <summary>What is in v{latest.version}</summary>
              <pre className="notes">{latest.notes || 'No notes were published.'}</pre>
            </details>
            {latest.blocked && <p role="status">{latest.blocked}.</p>}
            {check.updatable && latest.installable && !check.busy && pending === null && (
              <div className="actions">
                {confirming ? (
                  <>
                    <button className="primary" disabled={asking} onClick={() => void upgrade()}>
                      Yes, upgrade to v{latest.version}
                    </button>
                    <button type="button" className="quietLink" onClick={() => setConfirmed('')}>
                      Not now
                    </button>
                  </>
                ) : (
                  <button className="primary" onClick={() => setConfirmed(releaseKey(latest))}>
                    Upgrade to v{latest.version}
                  </button>
                )}
              </div>
            )}
            {confirming && (
              <small>
                The console restarts and is unavailable for a moment. If the new release fails its
                checks, the old one is put back.
              </small>
            )}
          </>
        )}
        {(check.busy || pending !== null) && (
          <p role="status">
            An upgrade is waiting or running. This page looks again every few seconds.
          </p>
        )}
        <h2>Last upgrade</h2>
        {last ? (
          <p>
            <Line of={last} />
          </p>
        ) : (
          <p>None yet.</p>
        )}
        {check.previous && (
          <>
            <h3>Go back to v{check.previous}</h3>
            <p>On this server’s host:</p>
            <CopyableValue value={'sudo sh /opt/openpassword/current/deploy/upgrade.sh --rollback ' + check.running} what="command" />
            <small>The vault is not restored: what was written since the upgrade stays.</small>
          </>
        )}
        {earlier.length > 0 && (
          <details>
            <summary>Earlier upgrades</summary>
            <ul>
              {earlier.map((o, i) => (
                <li key={i}>
                  <Line of={o} />
                </li>
              ))}
            </ul>
          </details>
        )}
      </section>
    </>
  )
}
