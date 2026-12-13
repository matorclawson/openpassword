// The form every digest is taken over, and the digest of one operation request. The request digest is part of the
// public contract: contracts/v1/README.md defines it byte for byte and contracts/v1/request-digest.json holds cases.
import { digest } from './store.ts'
import type { Invocation } from '../packages/schemas/index.ts'

export const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === 'object' && !Array.isArray(x)
      ? Object.fromEntries(
          Object.keys(x)
            .sort()
            .map((k) => [k, x[k]]),
        )
      : x,
  )

/** In hexadecimal, without the `sha256:` prefix a receipt carries. */
export const requestHash = (b: Invocation) =>
  digest(canonical([b.operation_id, b.arguments, b.expect ?? null, b.connector_revision ?? null]))
