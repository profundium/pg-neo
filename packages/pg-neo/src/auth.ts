import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { ChannelBinding } from '@pg-neo/connection-string'
import { AuthenticationError } from './errors.js'

const utf8Decoder = new TextDecoder('utf-8', { ignoreBOM: true })

// DER-encoded signature algorithm OIDs used to pick RFC 5929 tls-server-end-point hash
const SHA384_OIDS = [
  Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0c]), // sha384WithRSAEncryption
  Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03]), // ecdsa-with-SHA384
  Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x02]), // id-sha384
]

const SHA512_OIDS = [
  Buffer.from([0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0d]), // sha512WithRSAEncryption
  Buffer.from([0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x04]), // ecdsa-with-SHA512
  Buffer.from([0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x02, 0x03]), // id-sha512
]

function md5Hex(input: string | Uint8Array): string {
  return createHash('md5').update(input).digest('hex')
}

/** Computes PostgreSQL legacy MD5 password response (`md5<hex>`). */
export function computeMd5Password(user: string, password: string, salt: Uint8Array): string {
  const inner = md5Hex(password + user)
  const combined = Buffer.concat([Buffer.from(inner, 'utf8'), salt])
  return `md5${md5Hex(combined)}`
}

/**
 * Computes the RFC 5929 §4.1 `tls-server-end-point` channel binding digest
 * from the server's raw DER X.509 certificate.
 */
export function computeTlsServerEndPoint(peerCertDer: Buffer): Buffer {
  let algo: 'sha256' | 'sha384' | 'sha512' = 'sha256'
  if (SHA512_OIDS.some((oid) => peerCertDer.includes(oid))) {
    algo = 'sha512'
  } else if (SHA384_OIDS.some((oid) => peerCertDer.includes(oid))) {
    algo = 'sha384'
  }
  return createHash(algo).update(peerCertDer).digest()
}

export interface SelectedSaslMechanism {
  mechanism: 'SCRAM-SHA-256' | 'SCRAM-SHA-256-PLUS'
  gs2Header: string
  cbData?: Buffer | undefined
}

/** Selects `SCRAM-SHA-256-PLUS` or `SCRAM-SHA-256` honoring `channel_binding`. */
export function selectSaslMechanism(
  mechanisms: readonly string[],
  channelBinding: ChannelBinding,
  peerCertDer?: Buffer
): SelectedSaslMechanism {
  const hasPlus = mechanisms.includes('SCRAM-SHA-256-PLUS')
  const hasPlain = mechanisms.includes('SCRAM-SHA-256')

  if (channelBinding === 'require') {
    if (!peerCertDer || !hasPlus) {
      throw new AuthenticationError(
        'CHANNEL_BINDING_FAILED',
        !peerCertDer
          ? 'channel_binding=require cannot succeed without an encrypted TLS peer certificate'
          : 'Server does not advertise SCRAM-SHA-256-PLUS required by channel_binding=require'
      )
    }
    return {
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Header: 'p=tls-server-end-point,,',
      cbData: computeTlsServerEndPoint(peerCertDer),
    }
  }

  if (channelBinding === 'prefer' && peerCertDer && hasPlus) {
    return {
      mechanism: 'SCRAM-SHA-256-PLUS',
      gs2Header: 'p=tls-server-end-point,,',
      cbData: computeTlsServerEndPoint(peerCertDer),
    }
  }

  if (!hasPlain) {
    throw new AuthenticationError(
      'AUTH_UNSUPPORTED',
      `Unsupported SASL mechanisms advertised by server: ${mechanisms.join(', ')}`
    )
  }

  const gs2Header = peerCertDer !== undefined && channelBinding !== 'disable' ? 'y,,' : 'n,,'
  return {
    mechanism: 'SCRAM-SHA-256',
    gs2Header,
  }
}

function hmacSha256(key: Buffer, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest()
}

function sha256(data: Buffer): Buffer {
  return createHash('sha256').update(data).digest()
}

function parseScramAttributes(raw: string): Map<string, string> {
  const attrs = new Map<string, string>()
  for (const part of raw.split(',')) {
    const eq = part.indexOf('=')
    if (eq > 0) {
      attrs.set(part.slice(0, eq), part.slice(eq + 1))
    }
  }
  return attrs
}

/** Stateful SCRAM-SHA-256 / SCRAM-SHA-256-PLUS client authentication session. */
export class ScramSession {
  private readonly passwordNorm: string
  private readonly gs2Header: string
  private readonly cbData: Buffer | undefined
  private readonly clientNonce: string
  private clientFirstBare = ''
  private expectedServerSig: Buffer | undefined

  constructor(options: {
    password: string
    gs2Header: string
    cbData?: Buffer | undefined
    nonce?: string | undefined
  }) {
    this.passwordNorm = options.password.normalize('NFKC')
    this.gs2Header = options.gs2Header
    this.cbData = options.cbData
    this.clientNonce = options.nonce ?? randomBytes(18).toString('base64')
  }

  /** Builds the SCRAM `client-first-message`. */
  createClientFirstMessage(): string {
    this.clientFirstBare = `n=,r=${this.clientNonce}`
    return `${this.gs2Header}${this.clientFirstBare}`
  }

  /** Processes `server-first-message` and returns `client-final-message`. */
  processServerFirstMessage(serverFirstRaw: string | Uint8Array): string {
    const serverFirst =
      typeof serverFirstRaw === 'string' ? serverFirstRaw : utf8Decoder.decode(serverFirstRaw)
    const attrs = parseScramAttributes(serverFirst)

    const serverNonce = attrs.get('r')
    const saltB64 = attrs.get('s')
    const iterStr = attrs.get('i')

    if (!serverNonce || !saltB64 || !iterStr) {
      throw new AuthenticationError(
        'SCRAM_ERROR',
        `Malformed SCRAM server-first-message: ${serverFirst}`
      )
    }
    if (!serverNonce.startsWith(this.clientNonce)) {
      throw new AuthenticationError(
        'SCRAM_ERROR',
        'SCRAM server nonce does not begin with client nonce'
      )
    }

    const iterations = Number.parseInt(iterStr, 10)
    if (!Number.isInteger(iterations) || iterations < 4096) {
      throw new AuthenticationError('SCRAM_ERROR', `Invalid SCRAM iteration count: ${iterStr}`)
    }

    const salt = Buffer.from(saltB64, 'base64')
    const cbInput = this.cbData
      ? Buffer.concat([Buffer.from(this.gs2Header, 'utf8'), this.cbData])
      : Buffer.from(this.gs2Header, 'utf8')
    const channelBindingAttr = cbInput.toString('base64')
    const clientFinalWithoutProof = `c=${channelBindingAttr},r=${serverNonce}`

    const saltedPassword = pbkdf2Sync(
      Buffer.from(this.passwordNorm, 'utf8'),
      salt,
      iterations,
      32,
      'sha256'
    )
    const clientKey = hmacSha256(saltedPassword, 'Client Key')
    const storedKey = sha256(clientKey)
    const authMessage = `${this.clientFirstBare},${serverFirst},${clientFinalWithoutProof}`
    const clientSignature = hmacSha256(storedKey, authMessage)

    const proof = Buffer.allocUnsafe(clientKey.byteLength)
    for (let i = 0; i < clientKey.byteLength; i++) {
      proof[i] = clientKey[i]! ^ clientSignature[i]!
    }

    const serverKey = hmacSha256(saltedPassword, 'Server Key')
    this.expectedServerSig = hmacSha256(serverKey, authMessage)

    return `${clientFinalWithoutProof},p=${proof.toString('base64')}`
  }

  /** Verifies `server-final-message` (`v=`) via constant-time comparison. */
  verifyServerFinalMessage(serverFinalRaw: string | Uint8Array): void {
    const serverFinal =
      typeof serverFinalRaw === 'string' ? serverFinalRaw : utf8Decoder.decode(serverFinalRaw)
    const attrs = parseScramAttributes(serverFinal)

    const err = attrs.get('e')
    if (err !== undefined) {
      throw new AuthenticationError(
        'SCRAM_ERROR',
        `SCRAM authentication rejected by server: ${err}`
      )
    }

    const verifierB64 = attrs.get('v')
    if (!verifierB64 || !this.expectedServerSig) {
      throw new AuthenticationError(
        'SCRAM_ERROR',
        `Malformed SCRAM server-final-message: ${serverFinal}`
      )
    }

    const serverSig = Buffer.from(verifierB64, 'base64')
    if (
      serverSig.byteLength !== this.expectedServerSig.byteLength ||
      !timingSafeEqual(serverSig, this.expectedServerSig)
    ) {
      throw new AuthenticationError('SCRAM_ERROR', 'SCRAM server signature verification failed')
    }
  }
}
