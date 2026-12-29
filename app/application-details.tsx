import { useEffect, useState } from 'react'
import { stamp } from './console/words'

type Application = {
  id: string
  label: string
  audience: string
  active: number
}

type Detail = Application & { callback: string; expires: number; oidc?: 'server' | 'native' | null }
type DetailsState = { kind: 'loading' | 'unavailable' } | { kind: 'ready'; app: Detail }

export function ApplicationDetails({
  id,
  read,
}: {
  id: string
  read: () => Promise<Detail[]>
}) {
  const [state, setState] = useState<DetailsState>({ kind: 'loading' })

  useEffect(() => {
    let current = true
    read()
      .then((applications) => {
        const app = applications.find((row) => row.id === id)
        if (current)
          setState(
            app && Number.isFinite(new Date(app.expires).getTime())
              ? { kind: 'ready', app }
              : { kind: 'unavailable' },
          )
      })
      .catch(() => {
        if (current) setState({ kind: 'unavailable' })
      })
    return () => {
      current = false
    }
  }, [id, read])

  if (state.kind === 'loading') return <p role="status">Loading application details…</p>
  if (state.kind !== 'ready') return <p role="status">Application details are unavailable.</p>

  const app = state.app
  const expires = new Date(app.expires)
  const status = app.expires <= Date.now() ? 'Expired' : app.active ? 'Active' : 'Inactive'

  return (
    <dl className="application-details-fields">
      <div>
        <dt>Status</dt>
        <dd>{status}</dd>
      </div>
      <div>
        <dt>Sign-in</dt>
        <dd>
          {app.oidc === 'server'
            ? 'OpenID Connect, with a client secret'
            : app.oidc === 'native'
              ? 'OpenID Connect, without a secret'
              : 'OpenPassword delegation'}
        </dd>
      </div>
      <div>
        <dt>Application ID</dt>
        <dd>{app.id}</dd>
      </div>
      <div>
        <dt>Audience</dt>
        <dd>{app.audience}</dd>
      </div>
      <div>
        <dt>Callback URL</dt>
        <dd>{app.callback}</dd>
      </div>
      <div>
        <dt>Expires</dt>
        <dd>
          <time dateTime={expires.toISOString()}>{stamp(expires.getTime())}</time>
        </dd>
      </div>
    </dl>
  )
}
