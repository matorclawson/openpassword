import { createHash, generateKeyPairSync, sign } from 'node:crypto'

const defaultOrigin = 'http://localhost:3000'
const sha256 = (value: string | Buffer) => createHash('sha256').update(value).digest()

// The smallest ES256 authenticator the server's verifier accepts.
// The origin is the console's; its host name is the relying party.
export function authenticator(name = 'example-credential', origin = defaultOrigin) {
  const rp = new URL(origin).hostname
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
  const jwk = publicKey.export({ format: 'jwk' })
  const id = sha256(name).toString('base64url')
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
    const data = Buffer.concat([sha256(rp), Buffer.from([0x05]), count])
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
  // A registration answer without attestation, with user presence and verification.
  function register(challenge: string) {
    const length = Buffer.alloc(2)
    length.writeUInt16BE(32)
    const data = Buffer.concat([
      sha256(rp),
      Buffer.from([0x45, 0, 0, 0, 0]),
      Buffer.alloc(16),
      length,
      Buffer.from(id, 'base64url'),
      cose,
    ])
    const size = Buffer.alloc(2)
    size.writeUInt16BE(data.length)
    const attestation = Buffer.concat([
      Buffer.from('a363666d74646e6f6e656761747453746d74a068617574684461746159', 'hex'),
      size,
      data,
    ])
    return {
      id,
      rawId: id,
      type: 'public-key',
      clientExtensionResults: {},
      response: {
        clientDataJSON: Buffer.from(
          JSON.stringify({ type: 'webauthn.create', challenge, origin }),
        ).toString('base64url'),
        attestationObject: attestation.toString('base64url'),
      },
    }
  }
  return { id, cose, assert, register }
}
