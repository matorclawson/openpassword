'use client'
import { itemBody, templates } from '../item-templates'
import { ConsoleLogin } from '../authentication'
import { WorkspaceSwitcher } from '../workspace-switcher'
import { FingerprintOffer, laterKey } from '../fingerprint'
import { revokeGone, revokeTarget } from '../revoke-target'
import { budgetMicro, rateMicro } from '../money'
import { Appearance } from '../appearance'
import { watchActivity } from '../activity-feed'
import { describeActivityId } from '../activity-names'
import { usePathname, useRouter } from 'next/navigation'
import { grantSendLimit } from '../send-limit'
import { sealInput } from '../intake'
import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import {
  Vault,
  Menu,
  Download,
  LockKeyhole,
  X,
  RefreshCw,
} from 'lucide-react'
import { request } from './api'
import { ConsoleContext, type Console } from './context'
import { Brand } from './parts'
import { ConsoleDialog } from './dialog'
import { approvalCards } from '../screens/approval-cards'
import { waitingCount } from '../screens/waiting'
import { Crumbs } from './crumbs'
import { Identity } from './identity'
import { openSearch, Search, SearchTrigger } from './search'
import { Keys } from './keys'
import { paths, spaces, tabs, type Tab } from './nav'
import { readsOf } from './words'
import type { Connection, Workspace } from './types'
// The signed-in console: session, workspace data, navigation and the screen for the address. It is mounted by the
// layout every console route shares.
export function ConsoleShell({ children }: { children: React.ReactNode }) {
  const pathname = usePathname()
  const router = useRouter()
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
    (pathname.startsWith('/vault/') && pathname !== '/vault/private') ||
    (pathname === '/settings/team' && w && w.role !== 'owner')
      ? 'Vault items'
      : pathname === '/'
        ? 'Activity'
        : (tabs.find(([t]) => paths[t] === pathname)?.[0] ??
        (hostRequest
          ? 'Computers'
          : pathname === '/device' || bundle
            ? 'Agent access'
            : pathname.startsWith('/approvals/') || deposit
              ? 'Approvals'
              : 'Vault items'))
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
  // The sign-in link of a connected service being added.
  const [signIn, setSignIn] = useState('')
  const [sourceItem, setSourceItem] = useState<{ id: string; title: string } | null>(null)
  const dialog = useRef<HTMLDialogElement>(null),
    search = useRef<HTMLInputElement>(null)
  const [revision, R] = useState(0)
  useEffect(() => {
    document
      .querySelector('.spaceTabs a[aria-current="page"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'center' })
  }, [pathname, !!w])
  async function load() {
    const data = await request('admin/workspace?items=paged')
    W(data)
    R((r) => r + 1)
    return data as Workspace
  }
  useEffect(() => {
    load()
      .then((data) => {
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
      router.replace('/settings/security' + location.search)
      if (location.search.includes('signin=failed'))
        E('Social sign-in failed. Check the callback URL and try linking again.')
    }
  }, [])
  // What waits for the owner is read again while /approvals or /activity is on screen, so a new request appears
  // without a reload. An event is not enough: one made while the activity feed was connecting is already in its
  // first page, and a request expires without one.
  const signedIn = !!w
  useEffect(() => {
    if (!signedIn || !['/overview', '/approvals', '/activity'].includes(pathname)) return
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
    return () => {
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
  const counting = following && pathname !== '/approvals' && !!(w?.requests.length || w?.mcp_calls?.length || w?.api_calls?.length || w?.budget_requests?.length)
  useEffect(() => {
    if (!counting) return
    const timer = setInterval(() => {
      if (!document.hidden) load().catch(() => {})
    }, 10000)
    return () => clearInterval(timer)
  }, [counting])
  // What waits for this person: agent requests, writes to approve, deposited keys and key requests.
  const waiting = w && w.role !== 'viewer' ? waitingCount(w) : null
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
  // A provider sign-in comes back to the front page; go on to the page it was started from.
  useEffect(() => {
    if (!w) return
    const to = sessionStorage.getItem('openpassword.destination')
    sessionStorage.removeItem('openpassword.destination')
    if (to && /^\/(?!\/)/.test(to) && location.pathname === '/' && !location.search)
      router.replace(to)
  }, [!!w])
  function go(t: Tab) {
    router.push(paths[t])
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
        // Only delegation's form has a name to ask for.
        const delegated = f.audience !== undefined
        const a = await request('admin/apps', {
          label: f.label,
          callback: f.callback,
          // A standard sign-in app is known by the host it is on; delegation asks for the name.
          audience: delegated ? f.audience : new URL(String(f.callback)).hostname,
          days: Number(f.days),
          ...(delegated
            ? { classes: form.getAll('classes'), member_write_allowed: f.member_write_allowed === 'on' }
            : { oidc: { client: f.client, local: f.local === 'on' } }),
        })
        if (!delegated) {
          K(JSON.stringify({ issuer: location.origin, client_id: a.id, client_secret: a.client_secret }, null, 2))
          await load()
          return
        }
        if (a.check_credential) {
          K(a.check_credential)
          await load()
          return
        }
      }
      if (modal === 'item' && form.get('category') === 'connected_service') {
        const a = await request('admin/mcp', { label: f.label, url: f.url })
        // Not followed at once: the account to sign in with may be in another browser.
        setSignIn(a.url)
        M('mcpSignin')
        return
      }
      if (modal === 'mcpSignin') {
        const a = await request('admin/mcp/complete', { answer: f.answer })
        await load()
        close()
        router.push(a.redirect)
        return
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
              await load()
              // A new workspace starts on the front page.
              if (setup) go('Activity')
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
          : tab === 'Agent access'
            ? (['Give access', () => show('grant')] as const)
            : null
  const screen: Console = {
    w, tab, pathname, revision, busy, modal, error, work, load, show, go, q, Q, search, includes, active,
    expired, name, creation, startGrant, setSourceItem, linked, given, said: GV, depositCard, approvalCard, describe,
    canNotify: notifying === 'default',
    notify: () => void Notification.requestPermission().then(NP),
    give: (id) => {
      show('grant')
      AQ(id)
      GV('')
      // Reading only, to start: anything that writes stays one tick away and asks each time.
      C(readsOf(w, active[0]))
    },
  }
  return (
    <div className="shell">
      <FingerprintOffer key={w.tenant} request={request} done={() => void load()} />
      <aside data-navigation={navigation ? 'open' : 'closed'}>
        <Brand home />
        <p className="modelPlate">ZEO-OP // VAULT</p>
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
                  ? // Agent requests are counted on Activity.
                    waitingCount(w) - w.requests.length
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
        <Identity
          role={w.role}
          tenant={w.tenant}
          lock={() =>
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
        />
      </aside>
      <main className="desk" data-section={tab}>
        <header>
          <Crumbs tab={tab} pathname={pathname} />
          <div className="headActions">
            <SearchTrigger />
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
              (t) => !['Team', 'People', 'Computers', 'Applications', 'Updates'].includes(t) || w.role === 'owner',
            ) ?? []
          return pages.length > 1 && !hostRequest ? (
            <nav className="spaceTabs" aria-label={space!.name + ' sections'}>
              {pages.map((t) => (
                <a href={paths[t]} key={t} aria-current={t === tab ? 'page' : undefined}>
                  {(
                    { 'Agent access': 'Agents & Hosts', Workspace: 'General' } as Partial<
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
          <ConsoleContext.Provider value={screen}>{children}</ConsoleContext.Provider>
        </div>
      </main>
      <Keys search={openSearch} />
      <Search w={w} />
      <ConsoleDialog
        {...{ w, dialog, modal, signIn, selected, grantId, tokens, checked, asked, sourceItem, active }}
        {...{ busy, error, close, submit, M, S, G, C, AQ, setSourceItem }}
      />
    </div>
  )
}
