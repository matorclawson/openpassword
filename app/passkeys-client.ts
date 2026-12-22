type BrowserPasskeys = typeof PublicKeyCredential & {
  parseCreationOptionsFromJSON(v: unknown): PublicKeyCredentialCreationOptions
  parseRequestOptionsFromJSON(v: unknown): PublicKeyCredentialRequestOptions
}
// The browser's own wording for a cancelled or refused passkey prompt is long and technical. Anything that goes through
// here shows a short sentence instead, and carries `passkey: true` so the page can offer Try again.
export class PasskeyError extends Error {
  readonly passkey = true
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message)
  }
}
const sentences: Record<string, string> = {
  NotAllowedError: 'The passkey prompt was closed or timed out. Nothing was changed.',
  AbortError: 'The passkey prompt was closed or timed out. Nothing was changed.',
  InvalidStateError: 'This device already has a passkey for this account.',
  NotSupportedError: 'This browser or device cannot use that kind of passkey.',
  SecurityError: 'The browser would not use a passkey on this address.',
  ConstraintError: 'This device cannot confirm it is you. Try a device that unlocks with a face, a finger or a PIN.',
}
export function passkeyFailure(error: unknown) {
  const name = (error as Error | undefined)?.name ?? ''
  return error instanceof PasskeyError
    ? error
    : name in sentences
      ? new PasskeyError(sentences[name], name)
      : undefined
}
export async function guardPasskey<T>(run: () => Promise<T>) {
  try {
    return await run()
  } catch (e) {
    throw passkeyFailure(e) ?? e
  }
}
export async function usePasskey(options: unknown, enroll = false) {
  return guardPasskey(() => ask(options, enroll))
}
async function ask(options: unknown, enroll: boolean) {
  const api = window.PublicKeyCredential as BrowserPasskeys | undefined
  if (!api?.parseRequestOptionsFromJSON || !api.parseCreationOptionsFromJSON)
    throw Error('This browser does not support passkey sign-in.')
  const credential = enroll
    ? await navigator.credentials.create({ publicKey: api.parseCreationOptionsFromJSON(options) })
    : await navigator.credentials.get({ publicKey: api.parseRequestOptionsFromJSON(options) })
  if (!credential) throw Error('Authenticator cancelled.')
  return (credential as PublicKeyCredential & { toJSON(): unknown }).toJSON()
}
