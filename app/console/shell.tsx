'use client'
import { TeamOverview } from '../team-overview'
import { PrivateVault } from '../private-vault'
import { itemBody, templates } from '../item-templates'
import { ConsoleLogin } from '../authentication'
import { WorkspaceSwitcher } from '../workspace-switcher'
import { FingerprintOffer, laterKey } from '../fingerprint'
import { revokeGone, revokeTarget } from '../revoke-target'
import { BundlePage } from '../bundle-page'
import { DepositPage } from '../deposit-page'
import { HostRequestPage } from '../host-request-page'
import { budgetMicro, rateMicro } from '../money'
import { ProviderDirectory } from '../provider-directory'
import { Appearance } from '../appearance'
import { VaultReader } from '../vault-reader'
import { watchActivity } from '../activity-feed'
import { describeActivityId } from '../activity-names'
import { usePathname } from 'next/navigation'
import { Consumption } from '../consumption'
import { RemoteMcp } from '../remote-mcp'
import { UpdatesPanel } from '../updates-panel'
import { grantSendLimit } from '../send-limit'
import { sealInput } from '../intake'
import { useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Vault,
  Menu,
  Activity,
  Search,
  Plus,
  ChevronRight,
  Download,
  LockKeyhole,
  LogOut,
  Command,
  X,
  RefreshCw,
} from 'lucide-react'
import { request } from './api'
import { Brand } from './parts'
import { ConsoleDialog } from './dialog'
import { AgentLinks, grantState } from './grants'
import { AgentAccessList, AgentAccessNotices } from '../screens/agent-access'
import { ConnectionList, ConnectionMetrics } from '../screens/connections'
import { WorkspaceSettings } from '../screens/workspace-settings'
import { approvalCards } from '../screens/approval-cards'
import { Approvals } from '../screens/approvals'
import { ActivityScreen } from '../screens/activity'
import { paths, spaces, tabs, type Tab } from './nav'
import { readsOf } from './words'
import type { Connection, Workspace } from './types'
import type { Provider } from '../../packages/connectors'
// The signed-in console: session, workspace data, navigation and the screen for the address. It is mounted by the
// layout every console route shares.
export function ConsoleShell() {
  const pathname = usePathname()
  const [navigation, setNavigation] = useState(false)
  const [w, W] = useState<Workspace | null>(null)
  const bundle = pathname.startsWith('/bundles/') ? pathname.slice('/bundles/'.length) : ''
  const deposit = pathname.startsWith('/deposits/') ? pathname.slice('/deposits/'.length) : ''
  // The approval an agent's approval_url points at; shown first and marked in the queue.
  const linked = pathname.startsWith('/approvals/') ? pathname.slice('/approvals/'.length) : ''
  const hostRequest = pathname.startsWith('/computers/approve/')
    ? pathname.slice('/computers/approve/'.length)
    : ''
  const tab =
    pathname === '/' ||
    (pathname.startsWith('/vault/') && pathname !== '/vault/private') ||
    (pathname === '/settings/team' && w && w.role !== 'owner')
      ? 'Vault items'
      : (tabs.find(([t]) => paths[t] === pathname)?.[0] ??
        (hostRequest
          ? 'Workspace'
          : pathname === '/device' || bundle
            ? 'Agent access'
            : pathname.startsWith('/approvals/') || deposit
              ? 'Approvals'
              : 'Connections'))
  const [busy, B] = useState(false),
    [err, E] = useState(''),
    [q, Q] = useState(''),
    [modal, M] = useState(''),
    [selected, S] = useState(''),
    [grantId, G] = useState(''),
    [tokens, K] = useState(''),
    // The agent request chosen from the pinned list on /activity, preselected in Give access.
    [asked, AQ] = useState(''),
    // Said on Activity once an agent's request is approved, so the owner sees it worked.
    [said, setSaid] = useState({ tenant: '', text: '' }),
    // The approval whose Deny was pressed once and now asks to be confirmed.
    [denying, DN] = useState(''),
    // The linked approval is scrolled to once, not again on every live refresh.
    scrolled = useRef(''),
    [checked, C] = useState<string[]>([])
  // What was just done is shown only in the workspace it was done in, from the first render of another one.
  const given = said.tenant === w?.tenant ? said.text : ''
  // A caller that ran before this page had a workspace names the one it just read.
  const GV = (text: string, tenant = w?.tenant ?? '') => setSaid({ tenant, text })
  const [sourceItem, setSourceItem] = useState<{ id: string; title: string } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null),
    search = useRef<HTMLInputElement>(null)
  const [revision, R] = useState(0)
  async function load() {
    const data = await request('admin/workspace?items=paged')
    W(data)
    R((r) => r + 1)
    return data as Workspace
  }
  useEffect(() => {
    load()
      .then((data) => {
        // Activity is the owner's home: what waits for them is pinned there.
        if (data.role === 'owner' && location.pathname === '/' && !location.search)
          history.replaceState(null, '', '/activity')
        // Back from Google: say which connection this was, then drop the marker from the address.
        const back = new URLSearchParams(location.search),
          joined = back.get('connected') || back.get('reconnected') || back.get('other_account'),
          c = joined && data.connections.find((x) => x.id === joined)
        if (c) {
          if (back.has('other_account'))
            E(
              `Google signed in as ${back.get('signed_in_as')}, but ${c.label} is ${c.identity}. Choose Reconnect again and pick ${c.identity} at Google; nothing was changed.`,
            )
          else
            GV(
              back.has('reconnected')
                ? `${c.label} (${c.identity}) is reconnected. Agent access on it keeps working.`
                : `${c.label} (${c.identity}) is connected. Give an agent access to it from here.`,
              data.tenant,
            )
          history.replaceState(null, '', location.pathname)
        }
      })
      .catch((e) => {
        if (e.status !== 401) E(e.message)
      })
    if (new URLSearchParams(location.search).has('signin')) {
      history.replaceState(null, '', '/settings' + location.search)
      if (location.search.includes('signin=failed'))
        E('Social sign-in failed. Check the callback URL and try linking again.')
    }
  }, [])
  // What waits for the owner is read again while /approvals or /activity is on screen, so a new request appears
  // without a reload. An event is not enough: one made while the activity feed was connecting is already in its
  // first page, and a request expires without one.
  const signedIn = !!w
  useEffect(() => {
    if (!signedIn || (pathname !== '/approvals' && pathname !== '/activity')) return
    const timer = setInterval(() => {
      if (!document.hidden) load().catch(() => {})
    }, 3000)
    return () => clearInterval(timer)
  }, [signedIn, pathname])
  useEffect(() => {
    if (w && location.hash) {
      const target = document.getElementById(location.hash.slice(1))
      target?.focus()
      target?.scrollIntoView({ block: 'center' })
    }
  }, [w, pathname])
  useEffect(() => {
    if (modal) dialog.current?.showModal()
    else dialog.current?.close()
  }, [modal])
  useEffect(() => {
    const locked = (e: StorageEvent) => {
      if (e.key === 'openpassword.lock') {
        W(null)
        close()
      }
    }
    window.addEventListener('storage', locked)
    function key(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault()
        search.current?.focus()
      }
    }
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('storage', locked)
    }
  }, [])
  // Off the Activity tab the page still follows activity, so the waiting-request badge on every page updates
  // within seconds; a burst of events refreshes the workspace once. The Activity tab's own feed does this there.
  // A refresh that fails is tried again, since the feed has moved past its events and will not announce them twice.
  const following = !!w && w.role !== 'viewer' && tab !== 'Activity'
  useEffect(() => {
    if (!following) return
    const controller = new AbortController()
    let pending: ReturnType<typeof setTimeout> | undefined
    controller.signal.addEventListener('abort', () => clearTimeout(pending))
    const refresh = (delay: number) => {
      if (pending || controller.signal.aborted) return
      pending = setTimeout(() => {
        pending = undefined
        void load().catch(() => refresh(3000))
      }, delay)
    }
    // The first page also refreshes once: a request made between loading the page and connecting is not missed.
    watchActivity(controller.signal, (rows, first) => {
      if (first || rows.length) refresh(300)
    })
    return () => controller.abort()
  }, [following, w?.tenant])
  // A request expires without an event, so while the badge counts one there the workspace is also read on a timer.
  const counting = following && pathname !== '/approvals' && !!w?.requests.length
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => {
      if (!document.hidden) load().catch(() => {})
    }, 10000)
    return () => clearInterval(timer)
  }, [counting])
  // What waits for this person: agent requests, writes to approve, deposited keys and key requests.
  const waiting =
    w && w.role !== 'viewer'
      ? w.requests.length +
        w.approvals.length +
        (w.deposits?.length ?? 0) +
        (w.key_requests?.length ?? 0) +
        (w.host_requests?.length ?? 0)
      : null
  // The count last read, for one workspace: nothing is new until that workspace has been read once.
  const seen = useRef<{ tenant: string; count: number } | null>(null)
  const [notifying, NP] = useState(() =>
    typeof Notification === 'undefined' ? 'denied' : Notification.permission,
  )
  // The tab's title carries the count, so it shows from another tab; when the count grows while the page is hidden,
  // a browser notification says so, once the person has turned notifications on here.
  useEffect(() => {
    const base = 'OpenPassword · Workspace'
    document.title = waiting ? '(' + waiting + ') ' + base : base
    if (waiting === null || !w) {
      seen.current = null
      return
    }
    const before = seen.current?.tenant === w.tenant ? seen.current.count : null
    seen.current = { tenant: w.tenant, count: waiting }
    if (
      before !== null &&
      waiting > before &&
      document.hidden &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    )
      new Notification('OpenPassword', {
        body:
          waiting - before === 1
            ? 'Something new waits for you'
            : waiting - before + ' new items wait for you',
        tag: 'openpassword-waiting',
      })
  }, [waiting, w?.tenant])
  // Switching away or being signed out also forgets it, so it does not come back with the workspace.
  const saidIn = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (saidIn.current && saidIn.current !== w?.tenant) setSaid({ tenant: '', text: '' })
    saidIn.current = w?.tenant
  }, [w?.tenant])
  // What an activity row is about (app/activity-names.ts says which IDs can be named). Unknown IDs stay as they are.
  const describe = (id: string) => (w ? describeActivityId(w, id) : undefined)
  function close() {
    M('')
    AQ('')
    K('')
    E('')
  }
  const [retry, setRetry] = useState<(() => void) | null>(null)
  async function work(f: () => Promise<void>) {
    if (busy) return
    B(true)
    E('')
    setRetry(null)
    try {
      await f()
    } catch (e) {
      E((e as Error).message)
      if ((e as { passkey?: boolean }).passkey) setRetry(() => () => void work(f))
      if ((e as { status?: number }).status === 401) W(null)
    } finally {
      B(false)
    }
  }
  function go(t: Tab) {
    history.pushState(null, '', paths[t])
    Q('')
    E('')
  }
  function show(m: string, id = '') {
    setSourceItem(null)
    S(id)
    E('')
    K('')
    C([])
    G(
      w?.connections.find(
        (c) => c.active && (!c.access_expires_at || c.access_expires_at > Date.now()),
      )?.id || '',
    )
    M(m)
  }
  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    const f = Object.fromEntries(form)
    const expiry = (key: string) => (form.get(key) ? Date.parse(String(form.get(key)) + 'Z') : null)
    await work(async () => {
      if (!w) return
      let sealed: Awaited<ReturnType<typeof sealInput>> | undefined
      if (['oauth', 'connection', 'rotate'].includes(modal) && !(modal !== 'oauth' && sourceItem)) {
        const field = modal === 'oauth' ? 'client_secret' : 'secret'
        sealed = await sealInput(String(f[field]), await request('admin/intake', {}))
        delete f[field]
      }
      if (modal === 'oauth') {
        if (selected === 'notion') {
          const a = await request('admin/oauth/notion', {
            label: f.label,
            ownership: f.ownership,
            expires_at: expiry('expires_at'),
            client_id: f.client_id,
            sealed,
          })
          location.assign(a.url)
          return
        }
        const data = await request('admin/oauth/google', {
          ...f,
          expires_at: expiry('expires_at'),
          ...(sourceItem ? { vault_item_id: sourceItem.id } : { sealed }),
          resources: String(f.resources || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
        })
        location.assign(data.url)
        return
      }
      if (modal === 'app') {
        const a = await request('admin/apps', {
          label: f.label,
          callback: f.callback,
          audience: f.audience,
          days: Number(f.days),
          classes: form.getAll('classes'),
          member_write_allowed: f.member_write_allowed === 'on',
        })
        if (a.check_credential) {
          K(a.check_credential)
          await load()
          return
        }
      }
      if (modal === 'item') {
        const template = templates.find((t) => t.category === form.get('category'))
        if (!template) throw Error('Choose what kind of item this is')
        await request('admin/items', itemBody(template, form))
      }
      if (modal === 'deleteItem') {
        await request('admin/items/' + selected, undefined, 'DELETE')
        go('Vault items')
      }
      if (modal === 'member') {
        const a = await request('admin/members', { label: f.label, role: f.role })
        K(a.token)
        await load()
        return
      }
      if (modal === 'connection')
        await request('admin/connections', {
          ...f,
          expires_at: expiry('expires_at'),
          ...(sourceItem ? { vault_item_id: sourceItem.id } : { sealed }),
          resources: String(f.resources || '')
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean),
          provider: selected,
        })
      if (modal === 'label')
        await request('admin/connections/' + selected + '/label', { label: f.label })
      if (modal === 'sharing')
        await request('admin/connections/' + selected + '/sharing', {
          label: f.label,
          visibility: f.visibility,
          recipients: form.getAll('recipients'),
          expires_at: expiry('expires_at'),
          organization_expires_at: expiry('organization_expires_at'),
          recipient_expiries: Object.fromEntries(
            form.getAll('recipients').map((id) => [id, expiry('expires/' + id)]),
          ),
        })
      if (modal === 'reconnect') {
        // Back from Google, the same connection carries the new sign-in (see the callback's reconnect branch).
        const a = await request(
          'admin/connections/' + selected + '/oauth-reconnect',
          f.scope ? { scope: f.scope } : {},
        )
        location.href = a.url
        return
      }
      if (modal === 'rotate')
        await request(
          'admin/connections/' + selected + '/rotate',
          sourceItem ? { vault_item_id: sourceItem.id } : { sealed },
        )
      if (modal === 'revoke') {
        // What is revoked follows the item chosen, not the page it was chosen on.
        const target = revokeTarget(w!, selected)
        if (!target) throw Error(revokeGone)
        await request('admin/' + target.path + '/' + selected, undefined, 'DELETE')
        GV(target.label + ': access revoked.')
      }
      if (modal === 'workspace') {
        const a = await request('admin/workspaces', { label: f.label })
        await request('admin/switch', a)
      }
      if (modal === 'grant') {
        // An embeddings model is priced on input tokens only: its tariff has no output rate.
        const inputOnly = !!f.input_only
        if (
          f.budget &&
          (!f.model ||
            !f.input_rate ||
            (!inputOnly && !f.output_rate) ||
            !f.price_date ||
            !f.price_source)
        )
          throw Error(
            'A spending limit needs the model, the prices, the price list address and its date.',
          )
        if (f.budget && inputOnly && f.output_rate)
          throw Error('An input-only price has no output rate. Leave that field empty.')
        const sendLimit = grantSendLimit(checked, f.send_limit)
        const answered = w?.requests.find((r) => r.id === f.host_request)
        const a = await request('admin/grants', {
          host_request: f.host_request || undefined,
          connection_id: grantId,
          operations: checked,
          label: f.label,
          hours: Number(f.hours),
          enrollment: f.delivery === 'enroll' && !f.user_code,
          ...(f.user_code ? { user_code: f.user_code } : {}),
          ...(f.draft_limit ? { draft_limit: Number(f.draft_limit) } : {}),
          ...sendLimit,
          ...(f.call_budget ? { call_budget: Number(f.call_budget) } : {}),
          ...(f.model
            ? {
                model_lease: {
                  model: f.model,
                  calls: Number(f.calls),
                  max_tokens: Number(f.max_tokens),
                  ...(f.add_missing_limit ? { add_missing_limit: true } : {}),
                  ...(f.budget
                    ? {
                        tariff: {
                          budget_micro_usd: budgetMicro(String(f.budget)),
                          input: rateMicro(String(f.input_rate)),
                          ...(inputOnly
                            ? { kind: 'embedding' }
                            : { output: rateMicro(String(f.output_rate)) }),
                          source: f.price_source,
                          as_of: f.price_date,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        })
        if (a.enrollment_token || a.access_token) {
          S(a.device_id)
          K(a.enrollment_token || JSON.stringify(a, null, 2))
          await load()
          return
        }
        if (answered) {
          const service = w?.connections.find((c) => c.id === grantId)?.label
          GV(
            `${f.label} on ${answered.host} now has access to ${service} for ${f.hours} hours. ` +
              'The agent’s openpassword pair finishes on its own.',
          )
        }
      }
      await load()
      close()
    })
  }
  const error = err && (
    <p role="alert" className="error">
      {err}
      {retry && (
        <>
          {' '}
          <button type="button" onClick={retry}>
            Try again
          </button>{' '}
          <button type="button" onClick={() => location.reload()}>
            Sign in again
          </button>
        </>
      )}
    </p>
  )
  if (!w)
    return (
      <main className="login">
        <section className="loginArt">
          <Brand />
          <div className="plate" aria-hidden="true">
            <div className="spindle">
              <Vault strokeWidth={0.9} />
            </div>
          </div>
          <div className="loginFoot">
            <LockKeyhole size={16} /> Credential vault
          </div>
        </section>
        <div className="loginPane">
          <Appearance />
          <ConsoleLogin
            request={request}
            done={async (setup) => {
              const data = await load()
              // Activity is the owner's home, for a new workspace too: what waits for them is pinned there.
              if (setup || (data.role === 'owner' && pathname === '/')) go('Activity')
            }}
          />
          {error}
        </div>
      </main>
    )
  const active = w.connections.filter(
      (c) => c.active && (!c.access_expires_at || c.access_expires_at > Date.now()),
    ),
    // Services that still exist but whose sharing deadline has passed: extendable, not missing.
    expired = w.connections.filter(
      (c) => c.active && c.access_expires_at && c.access_expires_at <= Date.now(),
    ),
    name = w.workspaces.find((x) => x.id === w.tenant)?.label
  const includes = (...values: string[]) => values.join(' ').toLowerCase().includes(q.toLowerCase())
  const list = w.connections.filter((c) =>
    includes(c.label, c.identity, w.providers[c.provider].name, c.vault_item?.title || ''),
  )
  const { depositCard, approvalCard } = approvalCards({
    w, linked, scrolled, denying, deny: DN, busy, work, load, said: GV,
  })
  const startGrant = (c: Connection) => {
    show('grant')
    G(c.id)
  }
  const creation =
    w.role === 'viewer' && tab === 'Vault items'
      ? null
      : tab === 'Vault items'
        ? (['Add item', () => show('item')] as const)
        : tab === 'Connections'
          ? (['Add connection', () => show('connection', Object.keys(w.providers)[0])] as const)
          : tab === 'Agent access'
            ? (['Give access', () => show('grant')] as const)
            : null
  return (
    <div className="shell">
      <FingerprintOffer key={w.tenant} request={request} done={() => void load()} />
      <aside data-navigation={navigation ? 'open' : 'closed'}>
        <Brand home />
        <button
          className="mobileNavToggle"
          aria-expanded={navigation}
          aria-controls="workspace-nav"
          onClick={() => setNavigation(!navigation)}
        >
          {navigation ? <X size={16} /> : <Menu size={16} />}Menu
        </button>
        <WorkspaceSwitcher
          current={w.tenant}
          spaces={w.workspaces}
          canCreate={w.role === 'owner'}
          create={() => show('workspace')}
          change={(id) =>
            void work(async () => {
              await request('admin/switch', { id })
              await load()
              if (pathname.startsWith('/vault/')) go('Vault items')
            })
          }
        />
        <nav id="workspace-nav" aria-label="Workspace navigation">
          {spaces.map((sp) => {
            const open = sp.pages.includes(tab),
              Icon = tabs.find(([n]) => n === sp.home)![1],
              waiting =
                sp.name === 'Approvals'
                  ? w.approvals.length +
                    (w.deposits?.length ?? 0) +
                    (w.key_requests?.length ?? 0) +
                    (w.host_requests?.length ?? 0)
                  : sp.name === 'Activity' && w.role !== 'viewer'
                    ? w.requests.length
                    : 0
            return (
              <a href={paths[sp.home]} key={sp.name} aria-current={open ? 'page' : undefined}>
                <Icon size={18} />
                {sp.name}
                {waiting > 0 && (
                  <b
                    aria-label={
                      sp.name === 'Activity'
                        ? waiting + ' agent requests waiting'
                        : waiting + ' waiting'
                    }
                  >
                    {waiting}
                  </b>
                )}
              </a>
            )
          })}
        </nav>
        <div className="version">
          OpenPassword <code>v{w.version}</code>
        </div>
        <a className="sourceLink" href="/v1/openapi.json">
          HTTP API reference
        </a>
        <a className="sourceLink" href="/openpassword-source.tar.gz" download>
          Download source
        </a>
        <button
          className="signout"
          onClick={() =>
            work(async () => {
              await request('admin/logout', {})
              sessionStorage.removeItem(laterKey)
              try {
                localStorage.setItem('openpassword.lock', String(Date.now()))
              } catch {}
              W(null)
              close()
            })
          }
        >
          <LogOut size={16} /> Lock workspace
        </button>
      </aside>
      <main className="desk" data-section={tab}>
        <header>
          <span>
            {name} <ChevronRight size={14} /> {tab}
          </span>
          <div className="headActions">
            <Appearance />
            <button
              aria-label="Refresh workspace"
              disabled={busy}
              onClick={() =>
                work(async () => {
                  await load()
                })
              }
            >
              <RefreshCw size={16} />
            </button>
          </div>
        </header>
        {(() => {
          const space = spaces.find((x) => x.pages.includes(tab))
          const pages =
            space?.pages.filter(
              (t) => (t !== 'Team overview' && t !== 'Updates') || w.role === 'owner',
            ) ?? []
          return pages.length > 1 && !hostRequest ? (
            <nav className="spaceTabs" aria-label={space!.name + ' sections'}>
              {pages.map((t) => (
                <a href={paths[t]} key={t} aria-current={t === tab ? 'page' : undefined}>
                  {(
                    { 'Agent access': 'Agents & Hosts', Consumption: 'Usage' } as Partial<
                      Record<Tab, string>
                    >
                  )[t] ?? t}
                </a>
              ))}
            </nav>
          ) : null
        })()}
        <div className="canvas">
          {/* What was just done (given, approved, revoked, connected), on whichever page it was done. */}
          {given && <p role="status">{given}</p>}
          {hostRequest ? (
            <>
              {error && !modal && error}
              <HostRequestPage
                key={w.tenant + '/' + hostRequest}
                id={hostRequest}
                busy={busy}
                request={request}
                work={work}
              />
            </>
          ) : deposit ? (
            <>
              {error && !modal && error}
              <DepositPage
                key={w.tenant + '/' + deposit}
                id={deposit}
                revision={revision}
                busy={busy}
                request={request}
                work={work}
                reload={load}
              />
            </>
          ) : bundle ? (
            <>
              {error && !modal && error}
              <BundlePage
                key={w.tenant + '/' + bundle}
                id={bundle}
                revision={revision}
                providers={w.providers}
                busy={busy}
                request={request}
                work={work}
                reload={load}
                addKey={(provider) => show('connection', provider)}
              />
            </>
          ) : tab === 'Updates' ? (
            <UpdatesPanel key={w.tenant} request={request} owner={w.role === 'owner'} />
          ) : tab === 'Team overview' ? (
            <TeamOverview
              key={w.tenant}
              name={name || w.tenant}
              members={w.members}
              revision={revision}
              request={request}
              open={show}
            />
          ) : tab === 'Private vault' ? (
            <PrivateVault key={w.tenant} providers={w.providers} request={request} />
          ) : tab === 'Vault items' ? (
            <>
              {error && !modal && error}
              <VaultReader
                key={w.tenant}
                path={pathname}
                workspace={name || w.tenant}
                role={w.role}
                revision={revision}
                request={request}
                open={show}
                relationships={(item) => {
                  const linked = w.connections.filter((c) => c.vault_item?.id === item.id)
                  return (
                    <div className="accessMap">
                      <h2>Agent access</h2>
                      {linked.length ? (
                        linked.map((c) => (
                          <div key={c.id}>
                            <a href={'/connections#' + c.id}>{c.label}</a>
                            <small>{w.providers[c.provider].name} connection</small>
                            <AgentLinks w={w} c={c} />
                          </div>
                        ))
                      ) : (
                        <p>No visible provider connections use this item.</p>
                      )}
                      {w.role !== 'viewer' && (
                        <button
                          onClick={() => {
                            show('connection', Object.keys(w.providers)[0])
                            setSourceItem(item)
                          }}
                        >
                          Use for a provider connection
                        </button>
                      )}
                    </div>
                  )
                }}
              />
            </>
          ) : (
            <>
              <div className="heading">
                <div>
                  <h1>{tab}</h1>
                  <p>
                    {
                      {
                        Consumption: 'Review API requests, billed units and estimated spend.',
                        Connections: 'Manage the accounts your people and agents can use.',
                        Integrations:
                          'Explore providers and the operations each connection supports.',
                        'Agent access':
                          'Let an agent use one service account, only for the actions you pick, until a date.',
                        Approvals: 'Review the exact request before a provider write.',
                        'Vault items': 'Store shared passwords and secure notes.',
                        Workspace:
                          'Your sign-in, the people and computers here, and the pause switches.',
                        Activity: 'Inspect recent access decisions and provider activity.',
                      }[tab]
                    }
                  </p>
                </div>
                {creation && (
                  <button
                    className="primary"
                    disabled={busy || (tab === 'Agent access' && !active.length)}
                    onClick={creation[1]}
                  >
                    <Plus size={17} />
                    {creation[0]}
                  </button>
                )}
              </div>
              {error && !modal && error}
              {tab === 'Agent access' && (
                <AgentAccessNotices {...{ w, active, expired, pathname, show }} />
              )}
              {tab === 'Connections' && <ConnectionMetrics {...{ w, active }} />}
              <section className="panel">
                <div className="toolbar">
                  <h2>
                    {tab === 'Connections'
                      ? 'Credential vault'
                      : tab === 'Integrations'
                        ? 'Provider directory'
                        : tab === 'Agent access'
                          ? 'Agent access'
                          : tab === 'Approvals'
                            ? 'Review queue'
                            : tab === 'Workspace'
                              ? 'Workspace settings'
                              : tab === 'Consumption'
                                ? 'Usage report'
                                : 'Recent events'}
                  </h2>
                  {tab !== 'Consumption' && (
                    <label className="search">
                      <Search size={15} />
                      <input
                        ref={search}
                        aria-label={'Search ' + tab}
                        value={q}
                        onChange={(e) => Q(e.target.value)}
                        placeholder="Search…"
                      />
                      <Command size={12} />K
                    </label>
                  )}
                </div>
                {tab === 'Consumption' && <Consumption key={w.tenant} request={request} />}
                {tab === 'Connections' && (
                  <ConnectionList
                    {...{ w, list, active, q, show, startGrant }}
                    browse={() => go('Integrations')}
                  />
                )}
                {tab === 'Integrations' && (
                  <ProviderDirectory
                    providers={w.providers}
                    query={q}
                    open={(id) => show('provider', id)}
                  />
                )}
                {tab === 'Agent access' && (
                  <AgentAccessList {...{ w, active, includes, show }} />
                )}
                {tab === 'Approvals' && (
                  <Approvals
                    {...{ w, linked, given, busy, work, load, includes, depositCard, approvalCard }}
                  />
                )}
                {tab === 'Workspace' && (
                  <WorkspaceSettings
                    key={w.tenant}
                    {...{ w, revision, load, show, work, includes }}
                  />
                )}
                {tab === 'Activity' && (
                  <ActivityScreen
                    {...{ w, q, describe, load, depositCard, approvalCard }}
                    canNotify={notifying === 'default'}
                    notify={() => void Notification.requestPermission().then(NP)}
                    give={(id) => {
                      show('grant')
                      AQ(id)
                      GV('')
                      // Reading only, to start: anything that writes stays one tick away and asks each time.
                      C(readsOf(w, active[0]))
                    }}
                    review={() => go('Approvals')}
                  />
                )}
              </section>
              {tab === 'Connections' && w.role === 'owner' && (
                <RemoteMcp
                  key={w.tenant}
                  request={request}
                  agents={w.grants.filter((g) => grantState(w, g) === 'Active' && g.host)}
                />
              )}
            </>
          )}
        </div>
      </main>
      <ConsoleDialog
        {...{ w, dialog, modal, selected, grantId, tokens, checked, asked, sourceItem, active }}
        {...{ busy, error, close, submit, M, S, G, C, AQ, setSourceItem }}
      />
    </div>
  )
}
