'use client'
import { UpdatesPanel } from '../../../updates-panel'
import { request } from '../../../console/api'
import { useConsole } from '../../../console/context'

export default function Page() {
  const { w } = useConsole()
  return (
    <>
      <div className="heading">
        <div>
          <h1>About</h1>
          <p>OpenPassword v{w.version}</p>
        </div>
      </div>
      <section className="updates card about" aria-label="Source and API">
        <a href="/openpassword-source.tar.gz" download>
          Download source
        </a>
        <a href="/v1/openapi.json">HTTP API reference</a>
      </section>
      {w.role === 'owner' && <UpdatesPanel key={w.tenant} request={request} owner />}
    </>
  )
}
