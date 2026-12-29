'use client'
// HTTP APIs in the vault: a row in the list, the form that connects one, and its own page.
import { ArrowLeft, Globe } from 'lucide-react'
import { useCallback, useEffect, useState, type FormEvent } from 'react'
import { parseRules, ruleText, type Rule } from './http-api-text'

export type HttpApi = {
  id: string
  label: string
  origin: string
  auth: { type: 'bearer' } | { type: 'basic'; username: string } | { type: 'header'; name: string }
  rules: Rule[]
  grant_ids: string[]
}
type Request = (path: string, body?: unknown, method?: string) => Promise<any>

export const isApi = (id: string) => id.startsWith('api_')
export const newApi = 'api_new'

export function useHttpApis(request: Request, enabled: boolean, revision: number | string) {
  const [apis, A] = useState<HttpApi[]>(),
    [error, E] = useState('')
  const load = useCallback(async () => {
    if (!enabled) return
    try {
      A((await request('admin/apis')).apis)
      E('')
    } catch (e) {
      E((e as Error).message)
    }
  }, [enabled, request])
  useEffect(() => {
    void load()
  }, [load, revision])
  return { apis: enabled ? apis : [], error, load }
}

const go = (path: string) => history.pushState(null, '', path)
const follow = (e: React.MouseEvent<HTMLAnchorElement>) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return
  e.preventDefault()
  go(e.currentTarget.getAttribute('href')!)
}
const hostOf = (origin: string) => new URL(origin).host

export function HttpApiRow({ api, current }: { api: HttpApi; current: boolean }) {
  return (
    <div className="vaultRowWrap">
      <a id={'row-' + api.id} className="vaultRow" aria-current={current ? 'page' : undefined} href={'/vault/' + api.id} onClick={follow}>
        <span className="serviceMark" aria-hidden="true">
          <Globe size={19} />
        </span>
        <span className="rowText">
          <strong>{api.label}</strong>
          <small>HTTP API · {hostOf(api.origin)}</small>
        </span>
      </a>
    </div>
  )
}

const Back = () => (
  <a className="backlink" href="/vault" onClick={follow}>
    <ArrowLeft size={16} /> Back to vault
  </a>
)

function RuleFields({ rules }: { rules: Rule[] }) {
  return (
    <>
      <label>
        Without asking
        <textarea name="allow" rows={5} defaultValue={ruleText(rules, 'allow')} placeholder="GET /v1/**" spellCheck={false} />
      </label>
      <label>
        Ask me first
        <textarea name="ask" rows={5} defaultValue={ruleText(rules, 'ask')} placeholder="POST /v1/servers" spellCheck={false} />
      </label>
      <small>
        One call a line. <code>*</code> is one part of a path and a final <code>**</code> the rest. A call not listed is refused.
      </small>
    </>
  )
}

function useSubmit(reload: () => Promise<void>) {
  const [error, E] = useState(''),
    [busy, B] = useState(false),
    [saved, S] = useState(false)
  async function work(f: () => Promise<unknown>) {
    B(true)
    E('')
    S(false)
    try {
      await f()
      await reload()
      S(true)
    } catch (e) {
      E((e as Error).message)
    } finally {
      B(false)
    }
  }
  return { error, busy, saved, work }
}

export function NewHttpApi({ request, reload }: { request: Request; reload: () => Promise<void> }) {
  const [type, T] = useState<HttpApi['auth']['type']>('bearer')
  const { error, busy, work } = useSubmit(reload)
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const text = (name: string) => String(form.get(name) ?? '')
    void work(async () => {
      const { id } = await request('admin/apis', {
        label: text('label'),
        origin: text('origin').trim().replace(/\/$/, ''),
        auth: type === 'basic' ? { type, username: text('username') } : type === 'header' ? { type, name: text('header') } : { type },
        secret: text('secret'),
        rules: parseRules(text('allow'), text('ask')),
      })
      go('/vault/' + id)
    })
  }
  return (
    <div className="vaultContent reader service">
      <Back />
      <h1>Connect an HTTP API</h1>
      <form className="serviceCard" onSubmit={save} autoComplete="off">
        <label>
          Name
          <input name="label" required maxLength={200} placeholder="Cloudflare" autoFocus />
        </label>
        <label>
          Address
          <input name="origin" type="url" required placeholder="https://api.example.com" />
        </label>
        <label>
          How the key is sent
          <select value={type} onChange={(e) => T(e.target.value as typeof type)}>
            <option value="bearer">Bearer token</option>
            <option value="header">In a named header</option>
            <option value="basic">Basic sign-in</option>
          </select>
        </label>
        {type === 'header' && (
          <label>
            Header name
            <input name="header" required maxLength={100} placeholder="X-API-Key" />
          </label>
        )}
        {type === 'basic' && (
          <label>
            Username
            <input name="username" maxLength={200} />
          </label>
        )}
        <label>
          {type === 'basic' ? 'Password' : 'Key'}
          <input name="secret" type="password" required autoComplete="new-password" />
        </label>
        <RuleFields rules={[]} />
        {error && <p role="alert">{error}</p>}
        <div className="actions">
          <button className="primary" disabled={busy}>
            Connect
          </button>
        </div>
      </form>
    </div>
  )
}

export function HttpApiDetail({
  api,
  agents,
  request,
  reload,
}: {
  api: HttpApi
  // Agent access that a connected computer holds.
  agents: { id: string; label: string }[]
  request: Request
  reload: () => Promise<void>
}) {
  const { error, busy, saved, work } = useSubmit(reload)
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const secret = String(form.get('secret') ?? '')
    void work(() =>
      request('admin/apis/' + api.id, {
        rules: parseRules(String(form.get('allow')), String(form.get('ask'))),
        ...(secret ? { secret } : {}),
      }),
    )
  }
  return (
    <div className="vaultContent reader service">
      <Back />
      <div className="serviceHead">
        <span className="serviceMark" aria-hidden="true">
          <Globe size={22} />
        </span>
        <div>
          <h1>{api.label}</h1>
          <small>{hostOf(api.origin)}</small>
        </div>
      </div>
      <form
        className="serviceCard"
        aria-label="Which agents may call"
        onSubmit={(e) => {
          e.preventDefault()
          const grant_ids = new FormData(e.currentTarget).getAll('agent')
          void work(() => request('admin/apis/' + api.id + '/grants', { grant_ids }))
        }}
      >
        <h2>Who can call it</h2>
        {agents.length ? (
          <>
            <div className="agentPicks">
              {agents.map((a) => (
                <label key={a.id}>
                  <input type="checkbox" name="agent" value={a.id} defaultChecked={api.grant_ids.includes(a.id)} />
                  {a.label}
                </label>
              ))}
            </div>
            <div className="actions">
              <button disabled={busy}>Save agents</button>
            </div>
          </>
        ) : (
          <p>
            No agent access is on a connected computer yet. <a href="/agents">Give access</a> first.
          </p>
        )}
      </form>
      <form className="serviceCard" onSubmit={save} autoComplete="off">
        <RuleFields rules={api.rules} />
        <label>
          New key (Optional)
          <input name="secret" type="password" autoComplete="new-password" />
        </label>
        {error && <p role="alert">{error}</p>}
        {saved && <p role="status">Saved.</p>}
        <div className="actions">
          <button className="primary" disabled={busy}>
            Save
          </button>
          <button
            type="button"
            className="removeAction"
            disabled={busy}
            onClick={() => {
              if (!confirm('Remove ' + api.label + ' and its key?')) return
              void work(async () => {
                await request('admin/apis/' + api.id, undefined, 'DELETE')
                go('/vault')
              })
            }}
          >
            Remove
          </button>
        </div>
      </form>
    </div>
  )
}
