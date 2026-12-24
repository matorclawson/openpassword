// Public and read-only: is the service answering, and which version. Anyone may ask, so nothing but those two is said;
// the broker's fuller record stays at /api/health. The console asks its broker each time: a console that is up over a
// broker that is not is not healthy.
export const dynamic = 'force-dynamic'

export async function GET() {
  let ok = false
  let version: string | null = null
  try {
    const broker = 'http://127.0.0.1:' + (process.env.OPENPASSWORD_PORT || 4141) + '/health'
    const res = await fetch(broker, { cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(5000) })
    const said = (await res.json()) as { status?: unknown; build?: { version?: unknown } }
    ok = res.ok && said.status === 'ok'
    if (typeof said.build?.version === 'string') version = said.build.version
  } catch {
    // No answer, or not one a broker gives.
  }
  return Response.json({ ok, version }, { status: ok ? 200 : 503, headers: { 'Cache-Control': 'no-store' } })
}
