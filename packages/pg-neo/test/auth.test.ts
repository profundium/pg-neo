import { createHash, createHmac, pbkdf2Sync } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import {
  computeMd5Password,
  computeTlsServerEndPoint,
  ScramSession,
  selectSaslMechanism,
} from '../src/auth.js'
import { AuthenticationError } from '../src/errors.js'

describe('auth', () => {
  it('computes PostgreSQL MD5 password responses cleanly', () => {
    const salt = new Uint8Array([0x01, 0x02, 0x03, 0x04])
    const expectedInner = createHash('md5').update('secret_pwpostgres').digest('hex')
    const expected = `md5${createHash('md5')
      .update(Buffer.concat([Buffer.from(expectedInner, 'utf8'), salt]))
      .digest('hex')}`
    expect(computeMd5Password('postgres', 'secret_pw', salt)).toBe(expected)
  })

  it('selects SCRAM-SHA-256 or SCRAM-SHA-256-PLUS according to channel_binding', () => {
    const fakeCert = Buffer.from([
      0x30, 0x10, 0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02, 0x05, 0x00,
    ]) // includes SHA-384 OID
    const digest384 = computeTlsServerEndPoint(fakeCert)
    expect(digest384.byteLength).toBe(48)

    const fakeCert256 = Buffer.from([0x30, 0x03, 0x01, 0x02, 0x03])
    expect(computeTlsServerEndPoint(fakeCert256).byteLength).toBe(32)

    const plus = selectSaslMechanism(['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS'], 'prefer', fakeCert256)
    expect(plus.mechanism).toBe('SCRAM-SHA-256-PLUS')
    expect(plus.gs2Header).toBe('p=tls-server-end-point,,')
    expect(plus.cbData?.byteLength).toBe(32)

    const plain = selectSaslMechanism(
      ['SCRAM-SHA-256', 'SCRAM-SHA-256-PLUS'],
      'disable',
      fakeCert256
    )
    expect(plain.mechanism).toBe('SCRAM-SHA-256')
    expect(plain.gs2Header).toBe('n,,')

    expect(() => selectSaslMechanism(['SCRAM-SHA-256'], 'require', fakeCert256)).toThrow(
      AuthenticationError
    )
    expect(() => selectSaslMechanism(['SCRAM-SHA-256-PLUS'], 'require', undefined)).toThrow(
      AuthenticationError
    )
    expect(() => selectSaslMechanism(['PLAIN'], 'disable', undefined)).toThrow(AuthenticationError)
  })

  it('uses gs2Header y,, when SCRAM-SHA-256 fallback runs on TLS with prefer', () => {
    const fakeCert256 = Buffer.from([0x30, 0x03, 0x01, 0x02, 0x03])

    const preferTls = selectSaslMechanism(['SCRAM-SHA-256'], 'prefer', fakeCert256)
    expect(preferTls.mechanism).toBe('SCRAM-SHA-256')
    expect(preferTls.gs2Header).toBe('y,,')
    expect(preferTls.cbData).toBeUndefined()

    const disableTls = selectSaslMechanism(['SCRAM-SHA-256'], 'disable', fakeCert256)
    expect(disableTls.mechanism).toBe('SCRAM-SHA-256')
    expect(disableTls.gs2Header).toBe('n,,')

    const noTls = selectSaslMechanism(['SCRAM-SHA-256'], 'prefer', undefined)
    expect(noTls.mechanism).toBe('SCRAM-SHA-256')
    expect(noTls.gs2Header).toBe('n,,')
  })

  it('completes SCRAM-SHA-256 and validates server signatures and iterations', () => {
    const password = 'my-secret-password'
    const clientNonce = 'clientNonce123'
    const session = new ScramSession({
      password,
      gs2Header: 'n,,',
      nonce: clientNonce,
    })

    const clientFirst = session.createClientFirstMessage()
    expect(clientFirst).toBe(`n,,n=,r=${clientNonce}`)

    const salt = Buffer.from('randomsalt123456')
    const serverNonce = `${clientNonce}serverPart`
    const serverFirst = `r=${serverNonce},s=${salt.toString('base64')},i=4096`
    const clientFinal = session.processServerFirstMessage(serverFirst)
    expect(clientFinal.startsWith(`c=biws,r=${serverNonce},p=`)).toBe(true)

    const withoutProof = clientFinal.replace(/,p=[^,]+$/, '')
    const salted = pbkdf2Sync(
      Buffer.from(password.normalize('NFKC'), 'utf8'),
      salt,
      4096,
      32,
      'sha256'
    )
    const serverKey = createHmac('sha256', salted).update('Server Key').digest()
    const authMessage = `n=,r=${clientNonce},${serverFirst},${withoutProof}`
    const serverSig = createHmac('sha256', serverKey).update(authMessage).digest('base64')

    expect(() => session.verifyServerFinalMessage(`v=${serverSig}`)).not.toThrow()
    expect(() => session.verifyServerFinalMessage('v=wrongsig==')).toThrow(AuthenticationError)
    expect(() => session.verifyServerFinalMessage('e=invalid-proof')).toThrow(AuthenticationError)

    const badSession = new ScramSession({ password, gs2Header: 'n,,', nonce: 'abc' })
    badSession.createClientFirstMessage()
    expect(() => badSession.processServerFirstMessage('r=wrongprefix,s=AAAA,i=4096')).toThrow(
      AuthenticationError
    )
    expect(() => badSession.processServerFirstMessage('r=abcsrv,s=AAAA,i=100')).toThrow(
      AuthenticationError
    )
  })
})
