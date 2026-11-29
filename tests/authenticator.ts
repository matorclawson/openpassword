import { createHash, generateKeyPairSync, sign } from 'node:crypto'

const origin = 'http://localhost:3000'
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest()

// The smallest ES256 authenticator the server's verifier accepts.
export function authenticator() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const id = sha256('example-credential').toString('base64url')
  const cose = Buffer.concat([
    Buffer.from('a5010203262001215820', 'hex'),
    Buffer.from(jwk.x!, 'base64url'),
    Buffer.from('225820', 'hex'),
    Buffer.from(jwk.y!, 'base64url'),
  ])
  let counter = 0
  function assert(challenge: string) {
    const count = Buffer.alloc(4)
    count.writeUInt32BE(++counter)
    // RP ID hash, then user-present and user-verified, then the signature counter.
    const data = Buffer.concat([sha256('localhost'), Buffer.from([0x05]), count])
    const client = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge, origin }))
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: client.toString('base64url'),
        authenticatorData: data.toString('base64url'),
        signature: sign('sha256', Buffer.concat([data, sha256(client)]), privateKey).toString(
          'base64url',
        ),
      },
    }
  }
  return { id, cose, assert }
}
