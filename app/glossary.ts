// The words people see. GLOSSARY.md explains each one; every screen, CLI line, error, email and doc uses these.
export const terms = {
  agentAccess: 'agent access',
  connection: 'connection',
  computer: 'computer',
  approval: 'approval',
  activity: 'activity',
  owner: 'owner',
  member: 'member',
  workspace: 'workspace',
  pairingRequest: 'pairing request',
  passkey: 'passkey',
} as const

// Retired from anything a person reads. Code, SQL, API paths and JSON keys may keep them.
export const retiredTerms = [
  'grant',
  'grants',
  'Access grants',
  'Agent grant',
  'fingerprint',
] as const

// Matches a retired term as a word: grant, grants, Grant, Grants (and so Access grants and Agent grant).
// "granted" and "grantee" are other words and do not match. "Fingerprint" for a way to sign in or approve is a
// passkey; the fingerprint of a key or of a recipient (a digest people compare) keeps its name.
export const retiredTerm = /\bgrants?\b|(?<!\b(?:key|recipient)\s)\bfingerprints?\b/i
