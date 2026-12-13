import net from 'node:net'
import path from 'node:path'
import type { Duplex } from 'node:stream'
import tls from 'node:tls'
import { MessageEncoder } from '@pg-neo/protocol'
import type {
  ResolvedConnectionConfig,
  ResolvedConnectionSsl,
  ResolvedHostEndpoint,
} from './config.js'
import { ConnectionError, QueryAbortedError } from './errors.js'

/** Active network/TLS stream connected to a PostgreSQL endpoint. */
export interface Transport {
  readonly socket: Duplex
  readonly endpoint: ResolvedHostEndpoint
  readonly encrypted: boolean
  getPeerCertificateDer(): Buffer | undefined
  ref(): void
  unref(): void
  destroy(): void
}

function resolveUnixSocketPath(host: string, port: number): string {
  if (/\.s\.PGSQL\.\d+$/.test(host)) {
    return host
  }
  return path.posix.join(host, `.s.PGSQL.${port}`)
}

function wrapTlsOptions(
  ssl: ResolvedConnectionSsl,
  host: string,
  extra: Partial<tls.ConnectionOptions> = {}
): tls.ConnectionOptions {
  const opts: tls.ConnectionOptions = {
    rejectUnauthorized: ssl.rejectUnauthorized,
    ...extra,
  }
  if (ssl.ca !== undefined) opts.ca = ssl.ca
  if (ssl.cert !== undefined) opts.cert = ssl.cert
  if (ssl.key !== undefined) opts.key = ssl.key
  if (ssl.password !== undefined) opts.passphrase = ssl.password
  if (!net.isIP(host)) {
    opts.servername = host
  }
  if (!ssl.verifyHostname) {
    opts.checkServerIdentity = () => undefined
  }
  return opts
}

interface SocketStepHooks<T> {
  timeoutMs: number
  signal?: AbortSignal | undefined
  onTimeout: () => Error
  onAbort: () => Error
  attach: (resolve: (val: T) => void, reject: (err: Error) => void) => () => void
  onCancel?: () => void
}

function runSocketStepWithTimeout<T>(hooks: SocketStepHooks<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    let detach = () => {}

    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer)
      detach()
      hooks.signal?.removeEventListener('abort', onAbort)
    }

    const settleResolve = (value: T) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }

    const settleReject = (err: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }

    const onAbort = () => {
      if (settled) return
      settled = true
      cleanup()
      hooks.onCancel?.()
      reject(hooks.onAbort())
    }

    if (hooks.timeoutMs > 0) {
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        hooks.onCancel?.()
        reject(hooks.onTimeout())
      }, hooks.timeoutMs)
      timer.unref?.()
    }

    detach = hooks.attach(settleResolve, settleReject)
    hooks.signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function connectRawSocket(
  endpoint: ResolvedHostEndpoint,
  config: ResolvedConnectionConfig,
  signal?: AbortSignal
): Promise<{ socket: Duplex; isUnixSocket: boolean }> {
  const isUnixSocket = endpoint.host.startsWith('/')

  if (signal?.aborted) {
    return Promise.reject(new QueryAbortedError('QUERY_ABORTED', 'Connection aborted', 'not-sent'))
  }

  let socket: Duplex
  try {
    if (config.socketFactory) {
      socket = config.socketFactory({
        host: endpoint.host,
        port: endpoint.port,
        isUnixSocket,
      })
    } else if (isUnixSocket) {
      socket = net.createConnection({
        path: resolveUnixSocketPath(endpoint.host, endpoint.port),
      })
    } else {
      const tcpSocket = net.createConnection({
        host: endpoint.host,
        port: endpoint.port,
      })
      tcpSocket.setNoDelay(true)
      socket = tcpSocket
    }
  } catch (err) {
    return Promise.reject(
      new ConnectionError(
        'CONNECTION_FAILED',
        `Failed to create socket for ${endpoint.host}:${endpoint.port}`,
        {
          outcome: 'not-sent',
          host: endpoint.host,
          port: endpoint.port,
          cause: err,
        }
      )
    )
  }

  return runSocketStepWithTimeout({
    timeoutMs: config.connectTimeoutMs,
    signal,
    onCancel: () => socket.destroy(),
    onAbort: () => new QueryAbortedError('QUERY_ABORTED', 'Connection aborted', 'not-sent'),
    onTimeout: () =>
      new ConnectionError(
        'CONNECTION_TIMEOUT',
        `Connection timeout after ${config.connectTimeoutMs}ms to ${endpoint.host}:${endpoint.port}`,
        {
          outcome: 'not-sent',
          host: endpoint.host,
          port: endpoint.port,
        }
      ),
    attach: (resolve, reject) => {
      const onConnect = () => {
        if (socket instanceof net.Socket && !isUnixSocket) {
          socket.setNoDelay(true)
          if (config.keepAlive) {
            socket.setKeepAlive(true, config.keepAliveInitialDelayMillis)
          }
        }
        resolve({ socket, isUnixSocket })
      }
      const onError = (err: Error) => {
        socket.destroy()
        reject(
          new ConnectionError(
            'CONNECTION_FAILED',
            `Connection to ${endpoint.host}:${endpoint.port} failed: ${err.message}`,
            {
              outcome: 'not-sent',
              host: endpoint.host,
              port: endpoint.port,
              cause: err,
            }
          )
        )
      }

      if (config.socketFactory && !(socket instanceof net.Socket)) {
        // Custom pre-connected or virtual Duplex streams may already be open
        queueMicrotask(onConnect)
      } else {
        socket.once('connect', onConnect)
      }
      socket.once('error', onError)

      return () => {
        socket.removeListener('connect', onConnect)
        socket.removeListener('error', onError)
      }
    },
  })
}

function sendSslRequest(
  socket: Duplex,
  timeoutMs: number,
  endpoint: ResolvedHostEndpoint,
  signal?: AbortSignal
): Promise<'S' | 'N'> {
  const encoder = new MessageEncoder({ slabSize: 32, maxRetainedSize: 32 })
  const packet = encoder.begin().sslRequest().flush()

  return runSocketStepWithTimeout({
    timeoutMs,
    signal,
    onCancel: () => socket.destroy(),
    onAbort: () => new QueryAbortedError('QUERY_ABORTED', 'Connection aborted', 'not-sent'),
    onTimeout: () =>
      new ConnectionError('CONNECTION_TIMEOUT', `SSLRequest timeout after ${timeoutMs}ms`, {
        outcome: 'not-sent',
        host: endpoint.host,
        port: endpoint.port,
      }),
    attach: (resolve, reject) => {
      const onData = (chunk: Buffer) => {
        if (chunk.byteLength === 0) return
        const code = String.fromCharCode(chunk[0]!)
        if (code === 'S' || code === 'N') {
          resolve(code)
          return
        }
        socket.destroy()
        reject(
          new ConnectionError(
            'TLS_ERROR',
            `Unexpected response byte to SSLRequest: 0x${chunk[0]!.toString(16)}`,
            {
              outcome: 'not-sent',
              host: endpoint.host,
              port: endpoint.port,
            }
          )
        )
      }
      const onError = (err: Error) => {
        socket.destroy()
        reject(
          new ConnectionError('TLS_ERROR', `SSLRequest failed: ${err.message}`, {
            outcome: 'not-sent',
            host: endpoint.host,
            port: endpoint.port,
            cause: err,
          })
        )
      }
      const onClose = () => {
        reject(
          new ConnectionError('CONNECTION_CLOSED', 'Socket closed during SSLRequest', {
            outcome: 'not-sent',
            host: endpoint.host,
            port: endpoint.port,
          })
        )
      }

      socket.on('data', onData)
      socket.once('error', onError)
      socket.once('close', onClose)
      socket.write(packet)

      return () => {
        socket.removeListener('data', onData)
        socket.removeListener('error', onError)
        socket.removeListener('close', onClose)
      }
    },
  })
}

function upgradeToTls(
  rawSocket: Duplex | undefined,
  endpoint: ResolvedHostEndpoint,
  ssl: ResolvedConnectionSsl,
  config: ResolvedConnectionConfig,
  directAlpn: boolean,
  signal?: AbortSignal
): Promise<tls.TLSSocket> {
  const tlsOpts = wrapTlsOptions(ssl, endpoint.host, {
    ...(rawSocket ? { socket: rawSocket } : { host: endpoint.host, port: endpoint.port }),
    ...(directAlpn ? { ALPNProtocols: ['postgresql'] } : {}),
  })
  const tlsSocket = tls.connect(tlsOpts)

  return runSocketStepWithTimeout({
    timeoutMs: config.connectTimeoutMs,
    signal,
    onCancel: () => tlsSocket.destroy(),
    onAbort: () => new QueryAbortedError('QUERY_ABORTED', 'TLS handshake aborted', 'not-sent'),
    onTimeout: () =>
      new ConnectionError(
        'CONNECTION_TIMEOUT',
        `TLS handshake timeout after ${config.connectTimeoutMs}ms`,
        {
          outcome: 'not-sent',
          host: endpoint.host,
          port: endpoint.port,
        }
      ),
    attach: (resolve, reject) => {
      const onSecure = () => {
        if (directAlpn && tlsSocket.alpnProtocol !== 'postgresql') {
          const negotiated = tlsSocket.alpnProtocol
          tlsSocket.destroy()
          reject(
            new ConnectionError(
              'TLS_ERROR',
              `Direct TLS ALPN negotiation failed: expected 'postgresql', got ${JSON.stringify(negotiated)}`,
              {
                outcome: 'not-sent',
                host: endpoint.host,
                port: endpoint.port,
              }
            )
          )
          return
        }
        tlsSocket.setNoDelay(true)
        if (config.keepAlive) {
          tlsSocket.setKeepAlive(true, config.keepAliveInitialDelayMillis)
        }
        resolve(tlsSocket)
      }
      const onError = (err: Error) => {
        tlsSocket.destroy()
        reject(
          new ConnectionError('TLS_ERROR', `TLS handshake failed: ${err.message}`, {
            outcome: 'not-sent',
            host: endpoint.host,
            port: endpoint.port,
            cause: err,
          })
        )
      }
      const onClose = () => {
        reject(
          new ConnectionError('CONNECTION_CLOSED', 'Connection closed during TLS handshake', {
            outcome: 'not-sent',
            host: endpoint.host,
            port: endpoint.port,
          })
        )
      }

      tlsSocket.once('secureConnect', onSecure)
      tlsSocket.once('error', onError)
      tlsSocket.once('close', onClose)

      return () => {
        tlsSocket.removeListener('secureConnect', onSecure)
        tlsSocket.removeListener('error', onError)
        tlsSocket.removeListener('close', onClose)
      }
    },
  })
}

function makeTransport(
  socket: Duplex,
  endpoint: ResolvedHostEndpoint,
  encrypted: boolean
): Transport {
  return {
    socket,
    endpoint,
    encrypted,
    getPeerCertificateDer(): Buffer | undefined {
      if (!(socket instanceof tls.TLSSocket)) return undefined
      const peer = socket.getPeerCertificate(false)
      return peer.raw instanceof Buffer && peer.raw.byteLength > 0 ? peer.raw : undefined
    },
    ref() {
      if ('ref' in socket && typeof socket.ref === 'function') {
        socket.ref()
      }
    },
    unref() {
      if ('unref' in socket && typeof socket.unref === 'function') {
        socket.unref()
      }
    },
    destroy() {
      socket.destroy()
    },
  }
}

/** Opens a TCP/Unix socket to `endpoint` and performs PostgreSQL SSL negotiation if configured. */
export async function dialEndpoint(
  endpoint: ResolvedHostEndpoint,
  config: ResolvedConnectionConfig,
  signal?: AbortSignal
): Promise<Transport> {
  const ssl = config.ssl
  const isUnixSocket = endpoint.host.startsWith('/')

  // Direct TLS negotiation (PG 17+ ALPN `postgresql`) on TCP — libpq requires sslmode >= require
  if (config.sslnegotiation === 'direct' && !isUnixSocket && !config.socketFactory) {
    if (ssl === false || ssl.mode === 'prefer' || ssl.mode === 'allow') {
      throw new RangeError(
        `sslnegotiation="direct" requires sslmode "require", "verify-ca", or "verify-full" (got "${ssl === false ? 'disable' : ssl.mode}")`
      )
    }
    const tlsSocket = await upgradeToTls(undefined, endpoint, ssl, config, true, signal)
    return makeTransport(tlsSocket, endpoint, true)
  }

  const { socket } = await connectRawSocket(endpoint, config, signal)

  if (ssl === false || isUnixSocket) {
    return makeTransport(socket, endpoint, false)
  }

  // `sslmode=allow`: try plaintext first; Postgres SSL negotiation here only skips SSL unless required
  if (ssl.mode === 'allow') {
    return makeTransport(socket, endpoint, false)
  }

  const reply = await sendSslRequest(socket, config.connectTimeoutMs, endpoint, signal)

  if (reply === 'S') {
    const tlsSocket = await upgradeToTls(socket, endpoint, ssl, config, false, signal)
    return makeTransport(tlsSocket, endpoint, true)
  }

  // Server responded 'N' (SSL unavailable)
  if (ssl.mode === 'prefer') {
    return makeTransport(socket, endpoint, false)
  }

  socket.destroy()
  throw new ConnectionError(
    'TLS_REQUIRED',
    `Server at ${endpoint.host}:${endpoint.port} does not support SSL (sslmode=${ssl.mode})`,
    {
      outcome: 'not-sent',
      host: endpoint.host,
      port: endpoint.port,
    }
  )
}

/**
 * Sends an out-of-band PostgreSQL `CancelRequest` on a fresh short-lived socket and waits
 * for the server to close the cancel connection (confirming cancel dispatch, matching libpq).
 */
export async function sendCancelRequest(
  endpoint: ResolvedHostEndpoint,
  processId: number,
  secretKey: Uint8Array,
  config: ResolvedConnectionConfig,
  useTls = false
): Promise<void> {
  try {
    const encoder = new MessageEncoder({ slabSize: 64, maxRetainedSize: 64 })
    const packet = encoder.begin().cancelRequest(processId, secretKey).flush()

    const isUnixSocket = endpoint.host.startsWith('/')
    let socket: Duplex
    if (useTls && !isUnixSocket && config.ssl !== false && !config.socketFactory) {
      const ssl = config.ssl
      if (config.sslnegotiation === 'direct') {
        socket = await upgradeToTls(undefined, endpoint, ssl, config, true)
      } else {
        const raw = await connectRawSocket(endpoint, config)
        const reply = await sendSslRequest(raw.socket, config.connectTimeoutMs, endpoint)
        if (reply === 'S') {
          socket = await upgradeToTls(raw.socket, endpoint, ssl, config, false)
        } else if (ssl.mode === 'prefer' || ssl.mode === 'allow') {
          socket = raw.socket
        } else {
          raw.socket.destroy()
          return
        }
      }
    } else {
      const raw = await connectRawSocket(endpoint, config)
      socket = raw.socket
    }

    const timeoutMs = config.connectTimeoutMs > 0 ? Math.min(config.connectTimeoutMs, 5_000) : 5_000
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeListener('end', finish)
        socket.removeListener('close', finish)
        socket.removeListener('error', finish)
        socket.destroy()
        resolve()
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      socket.once('end', finish)
      socket.once('close', finish)
      socket.once('error', finish)
      socket.resume()
      socket.write(packet, (err) => {
        if (err) finish()
      })
    })
  } catch {
    // Best-effort out-of-band cancellation; never throw unhandled background error
  }
}
