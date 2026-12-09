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
