'use client'
// The one dialog every screen opens: what it asks for follows the `modal` chosen.
import type { Dispatch, FormEvent, ReactNode, RefObject, SetStateAction } from 'react'
import { useEffect, useRef, useState } from 'react'
import { X } from 'lucide-react'
import { describeAction } from '../action-words'
import { Choice } from '../choice'
import { CopyableValue } from '../copyable'
import { ItemPicker } from '../item-picker'
import { NewItem } from '../new-item'
import { resourceFields } from '../resource-words'
import { revokeGone, revokeTarget } from '../revoke-target'
import { templateSendAction, whatsappSendActions } from '../send-limit'
import { request } from './api'
import { actionButton as btn, ExpiryField } from './parts'
import type { Connection, Workspace } from './types'
import { approvalWords, budgetActions, draftActions, googleScopes, readsOf, stamp } from './words'

export type SourceItem = { id: string; title: string } | null

export function ConsoleDialog({
  w,
  dialog,
  modal,
  signIn,
  selected,
  grantId,
  tokens,
  checked,
  asked,
  sourceItem,
  active,
  busy,
  error,
  close,
  submit,
  M,
  S,
  G,
  C,
  AQ,
  setSourceItem,
}: {
  w: Workspace
  dialog: RefObject<HTMLDialogElement | null>
  modal: string
  signIn: string
  selected: string
  grantId: string
  tokens: string
  checked: string[]
  asked: string
  sourceItem: SourceItem
  active: Connection[]
  busy: boolean
  error: ReactNode
  close: () => void
  submit: (e: FormEvent<HTMLFormElement>) => void
  M: Dispatch<SetStateAction<string>>
  S: Dispatch<SetStateAction<string>>
  G: Dispatch<SetStateAction<string>>
  C: Dispatch<SetStateAction<string[]>>
  AQ: Dispatch<SetStateAction<string>>
  setSourceItem: Dispatch<SetStateAction<SourceItem>>
}) {
  const typed = useRef(false)
  // Whether a new application uses OpenPassword's own delegation in place of standard sign-in.
  const [delegated, setDelegated] = useState(false)
  useEffect(() => {
    typed.current = false
    setDelegated(false)
  }, [modal])
  // The close button asks what Esc asks, when something was typed.
  const dismiss = () => {
    // Issued credentials follow a sent form: nothing typed is left to discard.
    if (tokens || !typed.current || confirm('Discard what you typed?')) close()
  }
  const selectedConnection = w.connections.find((x) => x.id === grantId)
  const target = modal === 'revoke' ? revokeTarget(w, selected) : undefined
  return (
    <dialog
      ref={dialog}
      // Esc asks first when something was typed. It is caught as a key, because a browser may not let a second Esc
      // be stopped at the dialog's cancel event.
      onInput={() => (typed.current = true)}
      onKeyDown={(e) => {
        if (e.key !== 'Escape' || !typed.current) return
        e.preventDefault()
        setTimeout(dismiss)
      }}
      onCancel={close}
      aria-labelledby="dialog-title"
      // Giving access opens beside the page, as it does for a connected service.
      className={modal === 'grant' ? 'drawer accessDrawer' : undefined}
    >
      <div className="dialogHead">
        <h2 id="dialog-title">
          {
            (
              {
                item: 'New item',
                mcpSignin: 'Sign in to the service',
                deleteItem: 'Delete vault item',
                app: 'Register sign-in app (SSO)',
                member: tokens ? 'Member access token' : 'Add workspace member',
                oauth:
                  selected === 'notion'
                    ? 'Connect Notion with OAuth'
                    : 'Connect Google with OAuth',
                connection: 'Add a service account',
                provider: w.providers[selected]?.name,
                label: 'Edit connection label',
                sharing: 'Edit access',
                rotate: 'Rotate credential',
                reconnect: 'Reconnect with Google',
                revoke: 'Revoke access',
                grant: tokens ? 'Agent credentials' : 'Give an agent access',
                workspace: 'New workspace',
              } as Record<string, string>
            )[modal]
          }
        </h2>
        <button type="button" aria-label="Close dialog" onClick={dismiss}>
          <X size={18} />
        </button>
      </div>
      {tokens ? (
        <>
          {modal === 'grant' &&
            (() => {
              const issued = w.grants.find((g) => g.id === selected)
              if (!issued) return null
              const connection = w.connections.find((c) => c.id === issued.connection_id)
              return (
                <section className="itemPicker">
                  <strong>
                    {issued.label} can use {connection?.label || 'the provider connection'}
                  </strong>
                  <span>
                    {JSON.parse(issued.ops).join(', ')}
                    {issued.model && ' · ' + issued.model}
                  </span>
                  <span>Agent access expires {stamp(issued.expires)}</span>
                  <a href={'/agents#' + issued.id} onClick={close}>
                    View or revoke this agent access
                  </a>
                </section>
              )
            })()}
          <p>
            {modal === 'member'
              ? 'Send the sign-in address and token through a private channel. The token gives workspace access until you revoke the member.'
              : modal === 'app'
                ? tokens.startsWith('{')
                  ? 'Give these to the application, then activate it under Settings → Applications. A client secret is shown only now.'
                  : 'Copy the action-check credential now and provide it to the registered application.'
                : modal === 'grant' && !tokens.startsWith('{')
                  ? 'On the client machine, set OPENPASSWORD_BROKER to this server, run openpassword connect and paste this single-use token. It expires within 10 minutes.'
                  : 'Copy these credentials now. The access token expires in 15 minutes or when the agent access ends.'}
          </p>
          {modal === 'grant' && !tokens.startsWith('{') && (
            <>
              <a href="/openpassword-cli.cjs" download="openpassword">
                Download CLI (Node.js 24+)
              </a>
              <CopyableValue
                value={`export OPENPASSWORD_BROKER=${location.origin}\nopenpassword connect`}
                what="commands"
                multiline
              />
            </>
          )}
          {modal === 'member' ? (
            <>
              <p>Member sign-in address</p>
              <CopyableValue value={location.origin + '/?member=1'} what="address" />
              <p>Member access token</p>
              <CopyableValue value={tokens} what="member token" masked="Member access token" />
            </>
          ) : (
            <CopyableValue value={tokens} what="credentials" multiline />
          )}
        </>
      ) : (
        <form onSubmit={submit}>
          {modal === 'connection' && <h3 className="formGroup">Account</h3>}
          {modal === 'connection' && (
            <>
              <label>
                Service
                <select required value={selected} onChange={(e) => S(e.target.value)}>
                  {Object.entries(w.providers).map(([id, p]) => (
                    <option key={id} value={id}>
                      {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {w.providers[selected] && (
                <details key={'actions-' + selected}>
                  <summary>What agents can do with it</summary>
                  <ul>
                    {w.providers[selected].actions.map((a) => (
                      <li key={a.id}>
                        {describeAction(a.id)} <small>{a.id}</small>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
              <label>
                Account name
                <input name="label" required placeholder="Editorial account" />
                <small>Your own name for it.</small>
              </label>
              <label>
                Account email or ID
                <input name="external_identity" required placeholder="team@example.com" />
                <small>Whose account this key or password belongs to.</small>
              </label>
            </>
          )}
          {modal === 'connection' && resourceFields[selected] && (
            <label key={selected}>
              {resourceFields[selected].label}
              {resourceFields[selected].needed ? '' : ' (Optional)'}
              <input
                name="resources"
                required={resourceFields[selected].needed}
                placeholder={resourceFields[selected].example}
              />
              <small>Separate several with commas.</small>
              <details>
                <summary>What this limits</summary>
                <small>{resourceFields[selected].help}</small>
              </details>
            </label>
          )}
          {modal === 'connection' &&
            !sourceItem &&
            selected === 'google_workspace' &&
            btn('Sign in with Google instead', () => M('oauth'))}
          {modal === 'connection' &&
            !sourceItem &&
            selected === 'notion' &&
            btn('Authorize with Notion', () => M('oauth'))}
          {modal === 'oauth' && (
            <>
              <p>Register this redirect URI in your OAuth client settings.</p>
              <CopyableValue
                value={`${location.origin}/api/oauth/${selected === 'notion' ? 'notion' : 'google'}/callback`}
                what="address"
              />
              <label>
                Account name
                <input name="label" required />
              </label>
              <label>
                Client ID
                <input name="client_id" required />
              </label>
              <label>
                Client secret
                <input name="client_secret" type="password" required />
              </label>
              {selected !== 'notion' && (
                <>
                  <label>
                    Gmail label IDs it may read (Optional)
                    <input name="resources" />
                  </label>
                  <label>
                    What Google should allow
                    <select required name="scope">
                      {googleScopes.map((v) => (
                        <option key={v} value={'https://www.googleapis.com/auth/' + v}>
                          {v}
                        </option>
                      ))}
                    </select>
                  </label>
                </>
              )}
            </>
          )}
          {['connection', 'oauth'].includes(modal) && <h3 className="formGroup">Access</h3>}
          {['connection', 'oauth'].includes(modal) && (
            <Choice
              name="ownership"
              legend="Who owns it"
              defaultValue={w.role === 'owner' ? 'organization' : 'personal'}
              options={[
                { value: 'personal', label: 'Me', hint: 'Private until shared' },
                ...(w.role === 'owner'
                  ? [
                      {
                        value: 'organization',
                        label: 'Organization',
                        hint: 'Everyone in this workspace',
                      },
                    ]
                  : []),
              ]}
            />
          )}
          {['connection', 'oauth'].includes(modal) && (
            <ExpiryField label="Expires" name="expires_at" />
          )}
          {modal === 'label' && (
            <label>
              Connection label
              <input
                name="label"
                defaultValue={
                  w.connections.find((connection) => connection.id === selected)?.label
                }
                required
                onInput={(event) => {
                  const input = event.currentTarget
                  input.setCustomValidity(
                    [...input.value.trim()].length > 200 ? 'Use at most 200 characters.' : '',
                  )
                }}
              />
            </label>
          )}
          {modal === 'sharing' &&
            (() => {
              const c = w.connections.find((x) => x.id === selected)!
              return (
                <>
                  <label>
                    Account name
                    <input name="label" defaultValue={c.label} required />
                  </label>
                  <Choice
                    name="visibility"
                    legend="Who can use it"
                    defaultValue={c.visibility}
                    options={[
                      ...(c.source !== 'Organization'
                        ? [
                            { value: 'private', label: 'Only me' },
                            { value: 'specific', label: 'Specific people' },
                          ]
                        : []),
                      { value: 'organization', label: 'Whole organization' },
                    ]}
                  />
                  <ExpiryField
                    label="Credential expiry"
                    name="expires_at"
                    initial={c.expires_at}
                  />
                  <ExpiryField
                    label="Whole-organization sharing expiry"
                    name="organization_expires_at"
                    initial={c.organization_expires_at}
                  />
                  {c.source !== 'Organization' && (
                    <fieldset>
                      <legend>
                        People with access when “Specific people” is selected (Optional)
                      </legend>
                      {w.directory.map((m) => (
                        <div key={m.id}>
                          <label>
                            <input
                              type="checkbox"
                              name="recipients"
                              value={m.id}
                              defaultChecked={c.recipients.includes(m.id)}
                            />
                            {m.label}
                          </label>
                          <ExpiryField
                            label={m.label + ' sharing expiry'}
                            name={'expires/' + m.id}
                            initial={c.recipient_expiries[m.id]}
                          />
                        </div>
                      ))}
                    </fieldset>
                  )}
                </>
              )
            })()}
          {modal === 'connection' && <h3 className="formGroup">Secret</h3>}
          {['connection', 'rotate'].includes(modal) && w.role !== 'viewer' && (
            <ItemPicker request={request} selected={sourceItem} select={setSourceItem} />
          )}
          {modal === 'rotate' && (
            <p>Existing agent access will use the replacement credential.</p>
          )}
          {modal === 'reconnect' && (
            <>
              <p>
                Sign in to Google again as{' '}
                {w.connections.find((c) => c.id === selected)?.identity}. The connection and every
                agent access on it stay as they are; only its Google sign-in is renewed.
              </p>
              <label>
                What Google should allow (Optional)
                <select name="scope" defaultValue="">
                  <option value="">The same as before</option>
                  {googleScopes.map((v) => (
                    <option key={v} value={'https://www.googleapis.com/auth/' + v}>
                      {v}
                    </option>
                  ))}
                </select>
                <small>Choose one only if Google should allow something else this time.</small>
              </label>
            </>
          )}
          {['connection', 'rotate'].includes(modal) && !sourceItem && (
            <label>
              {selected === 'supabase_data'
                ? 'Project and key, as JSON'
                : selected === 'twilio'
                  ? 'Account SID and auth token, as SID:token'
                  : 'Key or password from the service'}
              <input type="password" autoComplete="new-password" name="secret" required />
            </label>
          )}
          {modal === 'revoke' && (
            <p>
              {target ? (
                <>
                  Revoke access for <strong>{target.label}</strong>? {target.effect}
                </>
              ) : (
                revokeGone
              )}
            </p>
          )}
          {modal === 'deleteItem' && <p>Delete this vault item from the workspace?</p>}
          {modal === 'item' && (
              <NewItem
                key={selected}
                preset={selected || undefined}
                owner={w.role === 'owner'}
                api={() => {
                  close()
                  history.pushState(null, '', '/vault/api_new')
                }}
                personal={() => {
                  close()
                  history.pushState(null, '', '/vault/private-new')
                }}
                account={() => {
                  S(Object.keys(w.providers)[0])
                  M('connection')
                }}
              />
            )}
          {modal === 'mcpSignin' && (
            <>
              <button type="button" className="primary" onClick={() => location.assign(signIn)}>
                Open sign-in page
              </button>
              <p>
                <small>Signed in to the service in another browser or on another computer? Open the link there.</small>
              </p>
              <CopyableValue value={signIn} what="sign-in link" />
              <label>
                Code or address from that browser
                <input name="answer" required maxLength={8000} autoComplete="off" spellCheck={false} />
              </label>
            </>
          )}
          {modal === 'app' && (
            <>
              <p>Lets another app offer “Sign in with OpenPassword”.</p>
              {!delegated && (
                <Choice
                  name="client"
                  legend="Kind of app"
                  defaultValue="server"
                  options={[
                    { value: 'server', label: 'Web app', hint: 'Keeps a secret on its server' },
                    { value: 'native', label: 'Desktop or command-line app', hint: 'Cannot keep a secret' },
                  ]}
                />
              )}
              <label>
                App name
                <input name="label" required />
              </label>
              <label>
                Return address
                <input name="callback" type="url" required placeholder="https://app.example.com/callback" />
                <small>Where the app receives the sign-in.</small>
              </label>
              {!delegated && (
                <label className="check">
                  <input type="checkbox" name="local" /> The address is on this computer, http://127.0.0.1 (Optional)
                </label>
              )}
              <details>
                <summary>Advanced</summary>
                <label>
                  Valid for, in days
                  <input name="days" type="number" min="1" max="365" defaultValue="365" required />
                </label>
                <label className="check">
                  <input type="checkbox" checked={delegated} onChange={(e) => setDelegated(e.target.checked)} /> Let the app act
                  for you, using OpenPassword delegation (Optional)
                </label>
              </details>
              {delegated && (
                <>
                  <label>
                    App ID or domain
                    <input name="audience" required placeholder="app.example.com" />
                    <small>The name the app expects to be called.</small>
                  </label>
                  <fieldset>
                    <legend>What the app may do for you (Optional)</legend>
                    {[
                      ['conversation.read', 'Read conversations'],
                      ['conversation.write', 'Write in conversations'],
                      ['attention.write', 'Ask for your attention'],
                    ].map(([c, words]) => (
                      <label key={c} className="check">
                        <input type="checkbox" name="classes" value={c} />
                        {words} (Optional)
                      </label>
                    ))}
                    <label className="check">
                      <input type="checkbox" name="member_write_allowed" />
                      Let editors approve actions that write (Optional)
                    </label>
                  </fieldset>
                </>
              )}
            </>
          )}
          {modal === 'member' && (
            <>
              <label>
                Member name
                <input name="label" required />
              </label>
              <Choice
                name="role"
                legend="Role"
                defaultValue="viewer"
                options={[
                  {
                    value: 'viewer',
                    label: 'Viewer',
                    hint: 'Can see what exists and the history',
                  },
                  {
                    value: 'editor',
                    label: 'Editor',
                    hint: 'Can open shared passwords and give access',
                  },
                ]}
              />
            </>
          )}
          {modal === 'workspace' && (
            <label>
              Workspace name
              <input name="label" required />
            </label>
          )}
          {modal === 'grant' && (
            <>
              <h3 className="formGroup">Agent</h3>
              <label>
                Agent name
                <input
                  name="label"
                  required
                  placeholder="Newsletter assistant"
                  defaultValue={w.requests.find((r) => r.id === asked)?.label}
                />
                <small>
                  {asked
                    ? 'The name the agent gave; change it if you like.'
                    : 'Your own name for it.'}
                </small>
              </label>
              <label>
                Service account
                <select required
                  value={grantId}
                  onChange={(e) => {
                    G(e.target.value)
                    C(asked ? readsOf(w, w.connections.find((c) => c.id === e.target.value)) : [])
                  }}
                >
                  {active.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label} · {c.source}
                    </option>
                  ))}
                </select>
              </label>
              <h3 className="formGroup">Permissions</h3>
              <fieldset>
                <legend>What it may do (pick at least one)</legend>
                <p>The agent never receives the password or key.</p>
                {selectedConnection && (
                  <div className="picks start" role="group" aria-label="Quick choices">
                    <button type="button" aria-label="All read-only" onClick={() => C(readsOf(w, selectedConnection))}>
                      Read-only
                    </button>
                    <button type="button"
                      onClick={() => C(w.providers[selectedConnection.provider].actions.map((a) => a.id))}
                    >Select all</button>
                    <button type="button" onClick={() => C([])}>Clear</button>
                  </div>
                )}
                {selectedConnection &&
                  w.providers[selectedConnection.provider].actions.map((a) => (
                    <label className="check" key={a.id}>
                      <input
                        type="checkbox"
                        value={a.id}
                        checked={checked.includes(a.id)}
                        onChange={(e) =>
                          C(
                            e.target.checked
                              ? [...checked, a.id]
                              : checked.filter((x) => x !== a.id),
                          )
                        }
                      />
                      <span>
                        {describeAction(a.id)}
                        <small>
                          {approvalWords(a, w.role === 'owner')}
                          {a.id}
                        </small>
                      </span>
                    </label>
                  ))}
              </fieldset>
              {w.role === 'owner' && checked.some((op) => draftActions.includes(op)) && (
                <label>
                  Unsent drafts it may make each day without asking (Optional)
                  <input name="draft_limit" type="number" min="1" max="100" />
                  <small>
                    Up to this many a day (UTC) are made without asking you; a HubSpot change that
                    names an audience still asks. Leave empty to be asked every time.
                  </small>
                </label>
              )}
              {checked.some((op) => whatsappSendActions.includes(op)) && (
                <label>
                  Twilio messages it may send each day
                  {checked.includes(templateSendAction) ? '' : ' (Optional)'}
                  <input
                    name="send_limit"
                    type="number"
                    min={checked.includes(templateSendAction) ? 1 : 0}
                    max="1000"
                    required={checked.includes(templateSendAction)}
                  />
                  <small>
                    Template and free-form sends count together, per day (UTC), whoever they are
                    from or to, and you still approve each one.{' '}
                    {checked.includes(templateSendAction)
                      ? 'Template messages are never sent without this limit.'
                      : 'Leave empty for no daily limit.'}
                  </small>
                </label>
              )}
              {w.role === 'owner' && checked.some((op) => budgetActions.includes(op)) && (
                <label>
                  Calls it may make without asking, until this access ends (Optional)
                  <input name="call_budget" type="number" min="1" max="1000" />
                  <small>
                    Up to this many image calls or key reveals are made without asking you. Leave
                    empty to be asked every time.
                  </small>
                </label>
              )}
              <h3 className="formGroup">Duration</h3>
              <label>
                How long, in hours
                <input type="number" min="1" max="720" defaultValue="24" name="hours" required />
              </label>
              <div>
                {[
                  ['1 day', 24],
                  ['7 days', 168],
                  ['30 days', 720],
                ].map(([words, hours]) => (
                  <button
                    key={words}
                    type="button"
                    onClick={(e) => {
                      const field = e.currentTarget.form?.elements.namedItem(
                        'hours',
                      ) as HTMLInputElement
                      field.value = String(hours)
                    }}
                  >
                    {words}
                  </button>
                ))}
              </div>
              {selectedConnection?.access_expires_at && (
                <small>
                  Access ends no later than {stamp(selectedConnection.access_expires_at)}.
                </small>
              )}
              {!!selectedConnection &&
                checked.includes(selectedConnection.provider + '.chat') && (
                  <fieldset>
                    <legend>Use a model without asking each time (Optional)</legend>
                    <label>
                      Model (Optional)
                      <input name="model" placeholder="The provider’s model name" />
                      <small>Leave empty to be asked before each request.</small>
                    </label>
                    <label>
                      Most requests (with a model)
                      <input name="calls" type="number" min="1" max="10000" defaultValue="10" />
                    </label>
                    <label>
                      Longest reply, in tokens (with a model)
                      <input
                        name="max_tokens"
                        type="number"
                        min="1"
                        max="32768"
                        defaultValue="1024"
                      />
                    </label>
                    <label className="check">
                      <input type="checkbox" name="add_missing_limit" />
                      <span>
                        If a request sets no length limit, use the agent access limit (Optional)
                      </span>
                    </label>
                    <details>
                      <summary>Spending limit (Optional)</summary>
                      <label>
                        Limit, US$, up to 1,000,000 (for a spending limit)
                        <input name="budget" inputMode="decimal" placeholder="5.00" />
                      </label>
                      <label>
                        Input price, US$ per million tokens, 0 to 1,000 (for a spending
                        limit)
                        <input name="input_rate" inputMode="decimal" />
                      </label>
                      <label>
                        Output price, US$ per million tokens, 0 to 1,000 (for a spending
                        limit, except embeddings)
                        <input name="output_rate" inputMode="decimal" />
                      </label>
                      <label>
                        <input type="checkbox" name="input_only" />
                        Embeddings model with no output price (Optional)
                      </label>
                      <label>
                        Web address of the price list (for a spending limit)
                        <input name="price_source" type="url" />
                      </label>
                      <label>
                        Date you read the price (for a spending limit)
                        <input name="price_date" type="date" />
                      </label>
                    </details>
                  </fieldset>
                )}
              {w.managed_hosts ? (
                <label>
                  Which agent request
                  <select
                    name="host_request"
                    required
                    defaultValue={asked}
                    onChange={(e) => {
                      // A name filled in from a request follows the request chosen; one the owner typed stays.
                      if (!asked || !e.target.value) return
                      const name = e.target.form!.elements.namedItem('label') as HTMLInputElement
                      const labelOf = (id: string) => w.requests.find((r) => r.id === id)?.label
                      if (name.value === labelOf(asked))
                        name.value = labelOf(e.target.value) ?? ''
                      AQ(e.target.value)
                    }}
                  >
                    <option value="">Choose a waiting request</option>
                    {w.requests.map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.label} on {r.host} · {r.id}
                      </option>
                    ))}
                  </select>
                  <small>
                    {w.requests.length
                      ? 'The request the agent made from its computer.'
                      : 'No agent is waiting. On the agent’s computer run openpassword pair; its request appears here and on Approvals.'}
                  </small>
                </label>
              ) : (
                <>
                  <Choice
                    name="delivery"
                    legend="How the agent receives it"
                    defaultValue="enroll"
                    options={[
                      {
                        value: 'enroll',
                        label: 'A one-time code',
                        hint: 'For the command-line client',
                      },
                      { value: 'api', label: 'API access tokens' },
                    ]}
                  />
                  <label>
                    Pairing code the agent showed (Optional)
                    <input name="user_code" />
                  </label>
                </>
              )}
            </>
          )}
          <div className="formFoot">
            {error}
            {modal === 'grant' && !checked.length && (
              <p id="grant-blocked">
                <small>Tick at least one thing it may do above to give access.</small>
              </p>
            )}
            {(modal === 'revoke' || modal === 'deleteItem') && (
              <button type="button" onClick={close}>
                Cancel
              </button>
            )}
            <button
              className={modal === 'revoke' || modal === 'deleteItem' ? 'danger' : 'primary'}
              disabled={
                busy || (modal === 'grant' && !checked.length) || (modal === 'revoke' && !target)
              }
              aria-describedby={modal === 'grant' && !checked.length ? 'grant-blocked' : undefined}
            >
              {
                (
                  {
                    item: 'Save item',
                    mcpSignin: 'Finish connecting',
                    deleteItem: 'Delete item',
                    app: 'Register application',
                    member: 'Create member token',
                    oauth: selected === 'notion' ? 'Continue to Notion' : 'Continue to Google',
                    connection: 'Save connection',
                    label: 'Save label',
                    sharing: 'Save changes',
                    rotate: 'Rotate credential',
                    reconnect: 'Continue to Google',
                    grant: 'Give access',
                    revoke: 'Revoke access',
                    workspace: 'Create workspace',
                  } as Record<string, string>
                )[modal]
              }
            </button>
          </div>
        </form>
      )}
    </dialog>
  )
}
