// A signing key is made inside the broker by its owner and never leaves it: nothing here reads, shows or exports the
// private half. An agent may ask for the public half and, in a later step, for a signature over bytes a validator
// accepts. A key is made for one purpose, which fixes its mode; a key id is never given another purpose or mode.
export const signingProvider = 'signing_key'
export const signingPublicKeyOperation = 'signing.public_key.get'
export const signingPublicKeysOperation = 'signing.public_keys.list'
export const signingSignOperation = 'signing.sign'
// purpose -> mode. `raw` signs exactly the bytes it was given (after the purpose's validator accepts them), so a
// verifier that checks a plain signature works unchanged; domain separation comes from the key being dedicated.
export const signingPurposes: Record<string, 'raw'> = { 'pomar.result/v1': 'raw' }
// signing: may sign; pending: made, not yet switched to; verify-only: kept so earlier signatures still verify;
// revoked: never to sign again (the time is stated, what it means for earlier signatures is the verifier's policy).
export const signingStates = ['pending', 'signing', 'verify-only', 'revoked'] as const
export type SigningState = (typeof signingStates)[number]
