// `openpassword api`: a call to an HTTP API the owner connected. The broker holds the key; this sends what to call.
import { randomUUID } from 'node:crypto'

export const apiUsage =
  'Usage: openpassword api [API_ID METHOD /path[?query] [--reason "why"] [--type CONTENT_TYPE] [--accept TYPE] [--key KEY]] (a request body is read from stdin)'

type Send = (path: string, body?: unknown) => Promise<any>
type Out = { write: (text: string | Buffer) => unknown; note: (text: string) => void }
type Options = { send: Send; out: Out; body: () => Promise<string | undefined>; wait?: () => Promise<unknown>; patience?: number }

export function parseApiCall(args: string[]) {
  const flags: Record<string, string> = {},
    plain: string[] = []
  for (let i = 0; i < args.length; i++) {
    const flag = /^--(reason|type|accept|key)$/.exec(args[i])?.[1]
    if (!flag) plain.push(args[i])
    else if (args[i + 1] === undefined || flag in flags) throw Error(apiUsage)
    else flags[flag] = args[++i]
  }
  const [api, method, target] = plain
  if (plain.length !== 3 || !/^api_[0-9a-f-]+$/.test(api) || !target.startsWith('/') || target.includes('#'))
    throw Error(apiUsage)
  const mark = target.indexOf('?')
  const headers = {
    ...(flags.type ? { 'content-type': flags.type } : {}),
    ...(flags.accept ? { accept: flags.accept } : {}),
  }
  return {
    api,
    call: {
      method: method.toUpperCase(),
      path: mark < 0 ? target : target.slice(0, mark),
      ...(mark < 0 ? {} : { query: target.slice(mark + 1) }),
      ...(Object.keys(headers).length ? { headers } : {}),
      ...(flags.reason ? { reason: flags.reason } : {}),
      idempotency_key: flags.key ?? randomUUID(),
    },
  }
}

/** Returns the exit status: 0 for a 2xx answer. The answer's body goes to stdout, everything else to stderr. */
export async function apiCommand(args: string[], { send, out, body, wait, patience = 86400000 }: Options) {
  if (!args.length) {
    for (const api of await send('/v1/apis')) {
      out.write(api.id + '  ' + api.label + '  ' + api.origin + '\n')
      for (const rule of api.rules) out.write('    ' + rule.method + ' ' + rule.path + (rule.mode === 'ask' ? '  (asks the owner)' : '') + '\n')
    }
    return 0
  }
  const { api, call } = parseApiCall(args)
  const text = ['GET', 'HEAD'].includes(call.method) ? undefined : await body()
  const request = { ...call, ...(text ? { body: text } : {}) }
  const until = Date.now() + patience
  let answer = await send('/v1/apis/' + api + '/calls', request)
  if (answer.state === 'pending') out.note('Waiting for the owner on the Approvals page. To resume later, repeat with --key ' + call.idempotency_key)
  while (answer.state === 'pending' && Date.now() < until) {
    await (wait ?? (() => new Promise((done) => setTimeout(done, 5000))))()
    answer = await send('/v1/apis/' + api + '/calls', request)
  }
  if (answer.state !== 'answered') {
    out.note(
      answer.state === 'unknown'
        ? 'The call may or may not have reached the API. Check there before asking again.'
        : 'The call was not answered: ' + answer.state,
    )
    return 1
  }
  if (!('status' in answer) || (answer.body === undefined && !answer.withheld)) {
    out.note('This call was already made, with status ' + answer.status + '. Its answer is not kept.')
    return 1
  }
  out.note('HTTP ' + answer.status)
  if (answer.withheld) {
    out.note(answer.withheld)
    return 1
  }
  out.write(Buffer.from(answer.body, 'base64'))
  return answer.status >= 200 && answer.status < 300 ? 0 : 1
}
