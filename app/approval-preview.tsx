export function ApprovalPreview({ operation, value }: { operation: string; value: unknown }) {
  if (
    operation === 'linkedin.post' &&
    value &&
    typeof value === 'object' &&
    'author' in value &&
    typeof value.author === 'string' &&
    'commentary' in value &&
    typeof value.commentary === 'string' &&
    'visibility' in value &&
    typeof value.visibility === 'string' &&
    'distribution' in value &&
    value.distribution != null &&
    'lifecycleState' in value &&
    typeof value.lifecycleState === 'string'
  ) {
    const { commentary_format: format, ...request } = value as typeof value & {
      commentary_format?: unknown
    }
    return (
      <section>
        <dl className="[&>dt]:font-semibold [&>dd]:mb-3 [&>dd>pre]:mt-1">
          <dt>Requested author</dt>
          <dd>
            <bdi>{value.author}</bdi>
          </dd>
          <dt>Visibility</dt>
          <dd>
            <bdi>{value.visibility}</bdi>
          </dd>
          <dt>Distribution</dt>
          <dd>
            <pre>{JSON.stringify(value.distribution, null, 2)}</pre>
          </dd>
          <dt>Publication state</dt>
          <dd>
            <bdi>{value.lifecycleState}</bdi>
          </dd>
          <dt>Post commentary</dt>
          <dd>
            <pre>
              <bdi>{value.commentary}</bdi>
            </pre>
            {format === 'linkedin-literal/1' && <p>LinkedIn receives this as literal text.</p>}
          </dd>
        </dl>
        <details>
          <summary>Review exact request</summary>
          <pre>{JSON.stringify(request, null, 2)}</pre>
        </details>
      </section>
    )
  }
  const object = value as {
    snapshot?: {
      schema: string
      render?: { html: string; reason: string }
      limits?: { truncated: boolean }
    }
    snapshot_digest?: string
  }
  if (
    value &&
    typeof value === 'object' &&
    'schema' in value &&
    value.schema === 'hubspot-issue/1'
  ) {
    const issue = value as {
      schema: string
      folder: string
      bundle_sha256: string
      files: { file_name: string; content_type: string; size_bytes: number }[]
      template_files: { path: string }[]
      update_draft?: unknown
    }
    return (
      <section>
        <strong>Publish issue assets</strong>
        <p>Files uploaded to {issue.folder} will be publicly accessible by URL.</p>
        <ul>
          {issue.files.map((f) => (
            <li key={f.file_name}>
              {f.file_name} · {f.content_type} · {f.size_bytes.toLocaleString()} bytes
            </li>
          ))}
        </ul>
        {issue.template_files.map((f) => (
          <p key={f.path}>Update draft template {f.path}</p>
        ))}
        {issue.update_draft ? <p>Update the linked newsletter draft</p> : null}
        <details>
          <summary>Review exact manifest and digest</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  if (value && typeof value === 'object' && 'schema' in value && value.schema === 'stored-secret-reveal/1') {
    const reveal = value as unknown as { connection: string; host: string | null }
    return (
      <section>
        <strong>
          Give the key <em>{reveal.connection}</em> to the computer <em>{reveal.host ?? 'unknown'}</em>
        </strong>
        <p>
          That computer receives the key itself, once, and its program keeps it. OpenPassword cannot take it back: if you
          later remove this agent access or this computer, replace the key at the service it belongs to. Approve only for
          a computer and a program you trust.
        </p>
      </section>
    )
  }
  if (value && typeof value === 'object' && 'schema' in value && value.schema === 'signing-request/1') {
    const sign = value as unknown as {
      key_id: string
      purpose: string
      computer: string | null
      document_sha256: string
      document_bytes: number
      attempt: string
      state: string
      exit_code: number | null
      command: string
    }
    return (
      <section>
        <strong>
          Sign a <code>{sign.purpose}</code> result for attempt <code>{sign.attempt}</code> with key{' '}
          <code>{sign.key_id}</code>
        </strong>
        <p>
          Asked by the computer <em>{sign.computer ?? 'unknown'}</em>. The result says the state is{' '}
          <code>{sign.state}</code> and the exit code is <code>{sign.exit_code === null ? 'none' : sign.exit_code}</code>;
          the command is <code>{sign.command}</code>. The document is {sign.document_bytes.toLocaleString()} bytes, sha256{' '}
          <code>{sign.document_sha256}</code>.
        </p>
        <p>
          A signature shows that this key was used by an approved computer on exactly these bytes. It does not show
          that the result is true.
        </p>
      </section>
    )
  }
  if (value && typeof value === 'object' && 'schema' in value && value.schema === 'secret-call/1') {
    type Unshown = { bytes: number; sha256: string }
    const call = value as unknown as {
      method: string
      origin: string
      path: string
      query: Record<string, string | Unshown>
      headers: Record<string, string | Unshown>
      body_bytes: number
      body_sha256: string | null
      body_shown: boolean
      body_text: string | null
    }
    const pairs = (r: Record<string, string | Unshown>) =>
      Object.entries(r).map(([k, v]) => (
        <li key={k}>
          <code>{k}</code>:{' '}
          {typeof v === 'string' ? (
            <code style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{v}</code>
          ) : (
            <em>
              not shown: {v.bytes.toLocaleString()} bytes, sha256 {v.sha256}
            </em>
          )}
        </li>
      ))
    return (
      <section>
        <strong>
          {call.method} {call.origin}
          {call.path}
        </strong>
        <p>Sent with the stored key, which the agent never sees.</p>
        {Object.keys(call.query).length ? (
          <>
            <p>Query</p>
            <ul>{pairs(call.query)}</ul>
          </>
        ) : null}
        {Object.keys(call.headers).length ? (
          <>
            <p>Headers</p>
            <ul>{pairs(call.headers)}</ul>
          </>
        ) : null}
        <p>
          Body: {call.body_bytes.toLocaleString()} bytes
          {call.body_sha256 ? ' · sha256 ' + call.body_sha256 : ''}
        </p>
        {call.body_text !== null ? (
          <>
            <p>The body, exactly as it is sent:</p>
            <pre style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-all' }}>{call.body_text}</pre>
          </>
        ) : call.body_bytes ? (
          <p>
            <strong>The body cannot be shown.</strong> You allowed unseen writes in this key's call policy; approve
            only if you know what this call sends.
          </p>
        ) : null}
      </section>
    )
  }
  if (
    value &&
    typeof value === 'object' &&
    'schema' in value &&
    value.schema === 'gemini-image-edit/1'
  ) {
    const edit = value as unknown as {
      model: string
      prompt: string
      image_size: string
      aspect_ratio?: string
      references: { position: number; sha256: string; size_bytes: number }[]
    }
    return (
      <section>
        <strong>Edit one image with Gemini</strong>
        <p>
          {edit.model} · {edit.image_size}
          {edit.aspect_ratio ? ' · ' + edit.aspect_ratio : ''}
        </p>
        <pre style={{ whiteSpace: 'pre-wrap' }}>{edit.prompt}</pre>
        <ol>
          {edit.references.map((r) => (
            <li key={r.position}>
              Image {r.position} · sha256 {r.sha256} · {r.size_bytes.toLocaleString()} bytes
            </li>
          ))}
        </ol>
        <details>
          <summary>Review exact request</summary>
          <pre>{JSON.stringify(value, null, 2)}</pre>
        </details>
      </section>
    )
  }
  const s = object?.snapshot
  if (s?.schema !== 'approval-snapshot/1' || typeof s.render?.html !== 'string')
    return <pre>{JSON.stringify(value, null, 2)}</pre>
  return (
    <section>
      <p>
        <strong>Partial preview</strong>
        {s.limits?.truncated ? ' · Content shortened to fit' : ''}
      </p>
      <iframe
        sandbox=""
        referrerPolicy="no-referrer"
        title="Draft approval preview"
        style={{ width: '100%', minHeight: 180, border: '1px solid #bcb4a8', background: 'white' }}
        srcDoc={
          '<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src ' +
          "'none'" +
          '">' +
          s.render.html
        }
      />
      <details>
        <summary>Approval details and digest</summary>
        <pre>
          {JSON.stringify(
            { ...s, render: undefined, snapshot_digest: object.snapshot_digest },
            null,
            2,
          )}
        </pre>
      </details>
    </section>
  )
}
