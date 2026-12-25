// Public and read-only: is the service answering, and which release. Anyone may ask, so nothing but that is said;
// the broker's fuller record stays at /api/health. The console asks its broker each time: a console that is up over a
// broker that is not is not healthy.
export const dynamic = 'force-dynamic'

export async function GET() {
  let ok = false
  // The release as the broker names it: tag, commit and the tagged commit's time.
  const release: Record<string, string | null> = { version: null, commit: null, released_at: null }
  try {
    const broker = 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + '/health'
    const res = await fetch(broker, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) })
    const said = (await res.json()) as Record<string, unknown>
    ok = res.ok && said.status === 'ok'
    for (const key of Object.keys(release)) if (typeof said[key] === 'string') release[key] = said[key] as string
  } catch {
    // No answer, or not one a broker gives.
  }
  return Response.json({ ok, status: ok ? 'ok' : 'unavailable', ...release }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
