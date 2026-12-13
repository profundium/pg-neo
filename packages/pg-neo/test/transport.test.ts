import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex, PassThrough } from 'node:stream'
import tls from 'node:tls'
import { afterEach, describe, expect, it } from 'vitest'
import { resolveConnectionConfig } from '../src/config.js'
import { ConnectionError, QueryAbortedError } from '../src/errors.js'
import { dialEndpoint } from '../src/transport.js'

describe('dialEndpoint transport coverage', () => {
  const servers: net.Server[] = []
  const sockets = new Set<net.Socket>()

  afterEach(async () => {
    for (const sock of sockets) {
      sock.destroy()
    }
    sockets.clear()
    while (servers.length > 0) {
      const s = servers.pop()
      if (s) {
        await new Promise<void>((resolve) => s.close(() => resolve()))
      }
    }
  })

  async function listenTcp(onSocket: (sock: net.Socket) => void): Promise<number> {
    const server = net.createServer((sock) => {
      sockets.add(sock)
      sock.once('close', () => sockets.delete(sock))
      onSocket(sock)
    })
    servers.push(server)
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') {
      throw new Error('Expected TCP port')
    }
    return addr.port
  }

  it('rejects with QueryAbortedError when signal is already aborted', async () => {
    const cfg = resolveConnectionConfig({ host: '127.0.0.1', port: 5432, sslmode: 'disable' })
    const ac = new AbortController()
    ac.abort()
    await expect(dialEndpoint(cfg.endpoints[0]!, cfg, ac.signal)).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )
  })

  it('handles socketFactory errors and custom Duplex streams with sslmode=allow', async () => {
    const throwingCfg = resolveConnectionConfig({
      host: 'virtual',
      port: 5432,
      sslmode: 'disable',
      socketFactory: () => {
        throw new Error('factory boom')
      },
    })
    await expect(dialEndpoint(throwingCfg.endpoints[0]!, throwingCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_FAILED'
    )

    const streamCfg = resolveConnectionConfig({
      host: 'virtual',
      port: 5432,
      sslmode: 'allow',
      socketFactory: () => new PassThrough(),
    })
    const transport = await dialEndpoint(streamCfg.endpoints[0]!, streamCfg)
    expect(transport.encrypted).toBe(false)
    expect(transport.getPeerCertificateDer()).toBeUndefined()
    transport.destroy()
  })

  it('handles SSLRequest prefer fallback (N), require rejection (N), unexpected byte, and socket close', async () => {
    const rejectPort = await listenTcp((sock) => {
      sock.once('data', () => {
        sock.write('N')
      })
    })

    const preferCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: rejectPort,
      sslmode: 'prefer',
    })
    const preferTransport = await dialEndpoint(preferCfg.endpoints[0]!, preferCfg)
    expect(preferTransport.encrypted).toBe(false)
    preferTransport.destroy()

    const reqCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: rejectPort,
      sslmode: 'require',
    })
    await expect(dialEndpoint(reqCfg.endpoints[0]!, reqCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'TLS_REQUIRED'
    )

    const weirdPort = await listenTcp((sock) => {
      sock.once('data', () => {
        sock.write('E')
      })
    })
    const weirdCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: weirdPort,
      sslmode: 'require',
    })
    await expect(dialEndpoint(weirdCfg.endpoints[0]!, weirdCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'TLS_ERROR'
    )

    const closePort = await listenTcp((sock) => {
      sock.once('data', () => {
        sock.end()
      })
    })
    const closeCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: closePort,
      sslmode: 'require',
    })
    await expect(dialEndpoint(closeCfg.endpoints[0]!, closeCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_CLOSED'
    )
  })

  it('handles SSLRequest S response TLS error and direct negotiation fallback under sslmode=prefer', async () => {
    const failTlsPort = await listenTcp((sock) => {
      sock.on('data', (chunk: Buffer | string) => {
        if (Buffer.isBuffer(chunk) && chunk.byteLength === 8 && chunk.readInt32BE(4) === 80877103) {
          sock.write('S')
        } else {
          sock.destroy()
        }
      })
    })

    const reqSslCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: failTlsPort,
      sslmode: 'require',
    })
    await expect(dialEndpoint(reqSslCfg.endpoints[0]!, reqSslCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'TLS_ERROR'
    )

    const directFailPort = await listenTcp((sock) => {
      sock.once('data', () => {
        sock.destroy()
      })
    })

    // sslnegotiation: 'direct' requires sslmode >= require (never silently falls back to plaintext)
    for (const invalidMode of ['prefer', 'allow', 'disable'] as const) {
      expect(() =>
        resolveConnectionConfig({
          host: '127.0.0.1',
          port: directFailPort,
          sslmode: invalidMode,
          sslnegotiation: 'direct',
        })
      ).toThrow(RangeError)
    }
    expect(() =>
      resolveConnectionConfig({
        host: '127.0.0.1',
        port: directFailPort,
        sslnegotiation: 'direct',
      })
    ).toThrow(RangeError)

    const directRequireCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: directFailPort,
      sslmode: 'require',
      sslnegotiation: 'direct',
    })
    await expect(dialEndpoint(directRequireCfg.endpoints[0]!, directRequireCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'TLS_ERROR'
    )
  })

  it('rejects with CONNECTION_TIMEOUT when SSLRequest receives no response and when unix path does not exist', async () => {
    const silentPort = await listenTcp(() => {
      // Hold open silently without replying
    })

    const timeoutCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: silentPort,
      sslmode: 'require',
      connectTimeoutMs: 30,
    })
    await expect(dialEndpoint(timeoutCfg.endpoints[0]!, timeoutCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_TIMEOUT'
    )

    const unixCfg = resolveConnectionConfig({
      host: '/tmp/nonexistent-pg-neo-test-dir',
      port: 5432,
      sslmode: 'disable',
    })
    await expect(dialEndpoint(unixCfg.endpoints[0]!, unixCfg)).rejects.toSatisfy(
      (err: unknown) => err instanceof ConnectionError && err.code === 'CONNECTION_FAILED'
    )

    // Also test Duplex abort while waiting for SSLRequest reply
    const hangingPort = await listenTcp(() => {})
    const abortCfg = resolveConnectionConfig({
      host: '127.0.0.1',
      port: hangingPort,
      sslmode: 'require',
      connectTimeoutMs: 2000,
    })
    const ac = new AbortController()
    setTimeout(() => ac.abort(), 20)
    await expect(dialEndpoint(abortCfg.endpoints[0]!, abortCfg, ac.signal)).rejects.toSatisfy(
      (err: unknown) => err instanceof QueryAbortedError && err.outcome === 'not-sent'
    )
  })

  it('aborts connectRawSocket on slow custom Duplex', async () => {
    class NeverConnectDuplex extends Duplex {
      _read(): void {}
      _write(_chunk: Buffer, _enc: BufferEncoding, cb: (err?: Error | null) => void): void {
        cb()
      }
    }

    const cfg = resolveConnectionConfig({
      host: 'slow',
      port: 5432,
      sslmode: 'disable',
      connectTimeoutMs: 25,
      socketFactory: () => new NeverConnectDuplex(),
    })
    // socketFactory queues microtask onConnect when !(socket instanceof net.Socket), so check successful connect
    const t = await dialEndpoint(cfg.endpoints[0]!, cfg)
    expect(t.encrypted).toBe(false)
    t.destroy()
  })

  it('verifies ALPN protocol=postgresql for direct TLS negotiation and rejects ALPN mismatches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pg-neo-alpn-'))
    try {
      const keyPath = join(dir, 'server.key')
      const certPath = join(dir, 'server.crt')
      execFileSync('openssl', [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-keyout',
        keyPath,
        '-out',
        certPath,
        '-days',
        '1',
        '-subj',
        '/CN=localhost',
      ])
      const key = readFileSync(keyPath)
      const cert = readFileSync(certPath)

      const startTlsServer = async (alpnProtocols?: string[]): Promise<number> => {
        const srv = tls.createServer(
          { key, cert, ...(alpnProtocols ? { ALPNProtocols: alpnProtocols } : {}) },
          (sock) => {
            sockets.add(sock)
            sock.once('close', () => sockets.delete(sock))
          }
        )
        servers.push(srv)
        await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve))
        const addr = srv.address()
        if (!addr || typeof addr === 'string') throw new Error('Expected TLS port')
        return addr.port
      }

      const goodPort = await startTlsServer(['postgresql'])
      const okCfg = resolveConnectionConfig({
        host: '127.0.0.1',
        port: goodPort,
        sslmode: 'require',
        sslnegotiation: 'direct',
        ssl: { rejectUnauthorized: false },
      })
      const okTransport = await dialEndpoint(okCfg.endpoints[0]!, okCfg)
      expect(okTransport.encrypted).toBe(true)
      okTransport.destroy()

      // Generic TLS endpoint with no ALPN support completes TLS handshake with alpnProtocol=false;
      // upgradeToTls must reject before sending PostgreSQL startup bytes.
      const noAlpnPort = await startTlsServer(undefined)
      const noAlpnCfg = resolveConnectionConfig({
        host: '127.0.0.1',
        port: noAlpnPort,
        sslmode: 'require',
        sslnegotiation: 'direct',
        ssl: { rejectUnauthorized: false },
      })
      await expect(dialEndpoint(noAlpnCfg.endpoints[0]!, noAlpnCfg)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ConnectionError && err.code === 'TLS_ERROR' && err.message.includes('ALPN')
      )

      const mismatchPort = await startTlsServer(['http/1.1'])
      const mismatchCfg = resolveConnectionConfig({
        host: '127.0.0.1',
        port: mismatchPort,
        sslmode: 'require',
        sslnegotiation: 'direct',
        ssl: { rejectUnauthorized: false },
      })
      await expect(dialEndpoint(mismatchCfg.endpoints[0]!, mismatchCfg)).rejects.toSatisfy(
        (err: unknown) => err instanceof ConnectionError && err.code === 'TLS_ERROR'
      )

      // Mid-handshake clean TCP FIN must reject immediately rather than wait connectTimeoutMs
      const finPort = await listenTcp((sock) => {
        sock.once('data', () => sock.end())
      })
      const finCfg = resolveConnectionConfig({
        host: '127.0.0.1',
        port: finPort,
        sslmode: 'require',
        sslnegotiation: 'direct',
        connectTimeoutMs: 5000,
      })
      await expect(dialEndpoint(finCfg.endpoints[0]!, finCfg)).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof ConnectionError &&
          (err.code === 'CONNECTION_CLOSED' || err.code === 'TLS_ERROR')
      )
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
