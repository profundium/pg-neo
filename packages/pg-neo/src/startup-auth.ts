import type { BackendMessage, MessageEncoder, TransactionStatus } from '@pg-neo/protocol'
import { computeMd5Password, ScramSession, selectSaslMechanism } from './auth.js'
import type { ResolvedConnectionConfig } from './config.js'
import { AuthenticationError } from './errors.js'

export interface StartupAuthHost {
  readonly config: ResolvedConnectionConfig
  readonly encoder: MessageEncoder
  getPeerCertificateDer(): Buffer | undefined
  writePacket(packet: Buffer): void
  failStartup(err: Error): void
  completeStartup(txStatus: TransactionStatus): void
}

/**
 * Isolated PostgreSQL startup authentication state machine supporting trust, cleartext,
 * MD5, SCRAM-SHA-256, and SCRAM-SHA-256-PLUS channel binding.
 */
export class StartupAuthSession {
  private scramSession: ScramSession | undefined
  private scramUsedPlus = false
  private scramVerified = false

  reset(): void {
    this.scramSession = undefined
    this.scramUsedPlus = false
    this.scramVerified = false
  }

  handleMessage(msg: BackendMessage, host: StartupAuthHost): void {
    switch (msg.kind) {
      case 'AuthenticationOk':
        this.handleAuthOk(host)
        return

      case 'AuthenticationCleartextPassword':
        if (this.rejectIfChannelBindingRequired('cleartext password', host)) return
        void this.sendCleartextOrMd5(undefined, host)
        return

      case 'AuthenticationMD5Password':
        if (this.rejectIfChannelBindingRequired('MD5 password', host)) return
        void this.sendCleartextOrMd5(msg.salt, host)
        return

      case 'AuthenticationSASL':
        void this.startSasl(msg.mechanisms, host)
        return

      case 'AuthenticationSASLContinue':
        this.handleSaslContinue(msg.data, host)
        return

      case 'AuthenticationSASLFinal':
        this.handleSaslFinal(msg.data, host)
        return

      case 'AuthenticationUnsupported':
        host.failStartup(
          new AuthenticationError(
            'AUTH_UNSUPPORTED',
            `Unsupported PostgreSQL authentication method code: ${msg.authType}`
          )
        )
        return

      case 'ErrorResponse': {
        const err = msg.error.code?.startsWith('28')
          ? new AuthenticationError('AUTH_FAILED', msg.error.message, msg.error)
          : msg.error
        host.failStartup(err)
        return
      }

      case 'ReadyForQuery':
        if (
          host.config.channel_binding === 'require' &&
          !(this.scramUsedPlus && this.scramVerified)
        ) {
          host.failStartup(
            new AuthenticationError(
              'CHANNEL_BINDING_FAILED',
              'Connection became ready without verified SCRAM-SHA-256-PLUS while channel_binding=require'
            )
          )
          return
        }
        host.completeStartup(msg.status)
        return
    }
  }

  private handleAuthOk(host: StartupAuthHost): void {
    if (this.scramSession !== undefined && !this.scramVerified) {
      host.failStartup(
        new AuthenticationError(
          'SCRAM_ERROR',
          'Server sent AuthenticationOk before completing SCRAM verification'
        )
      )
      return
    }
    if (host.config.channel_binding === 'require' && !(this.scramUsedPlus && this.scramVerified)) {
      host.failStartup(
        new AuthenticationError(
          'CHANNEL_BINDING_FAILED',
          'Server did not complete SCRAM-SHA-256-PLUS while channel_binding=require'
        )
      )
      return
    }
    this.scramSession = undefined
  }

  private rejectIfChannelBindingRequired(methodLabel: string, host: StartupAuthHost): boolean {
    if (host.config.channel_binding !== 'require') {
      return false
    }
    host.failStartup(
      new AuthenticationError(
        'CHANNEL_BINDING_FAILED',
        `Server requested ${methodLabel} authentication while channel_binding=require`
      )
    )
    return true
  }

  private handleSaslContinue(data: Uint8Array, host: StartupAuthHost): void {
    try {
      if (!this.scramSession) {
        throw new AuthenticationError(
          'SCRAM_ERROR',
          'Received AuthenticationSASLContinue without active SCRAM session'
        )
      }
      const clientFinal = this.scramSession.processServerFirstMessage(data)
      host.writePacket(host.encoder.begin().saslResponse(clientFinal).flush())
    } catch (err) {
      host.failStartup(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private handleSaslFinal(data: Uint8Array, host: StartupAuthHost): void {
    try {
      if (!this.scramSession) {
        throw new AuthenticationError(
          'SCRAM_ERROR',
          'Received AuthenticationSASLFinal without active SCRAM session'
        )
      }
      this.scramSession.verifyServerFinalMessage(data)
      this.scramVerified = true
    } catch (err) {
      host.failStartup(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private async resolvePassword(host: StartupAuthHost): Promise<string> {
    const p = host.config.password
    return typeof p === 'function' ? await p() : (p ?? '')
  }

  private async sendCleartextOrMd5(
    salt: Uint8Array | undefined,
    host: StartupAuthHost
  ): Promise<void> {
    try {
      const pw = await this.resolvePassword(host)
      const wirePw = salt ? computeMd5Password(host.config.user, pw, salt) : pw
      host.writePacket(host.encoder.begin().password(wirePw).flush())
    } catch (err) {
      host.failStartup(err instanceof Error ? err : new Error(String(err)))
    }
  }

  private async startSasl(mechanisms: readonly string[], host: StartupAuthHost): Promise<void> {
    try {
      const selected = selectSaslMechanism(
        mechanisms,
        host.config.channel_binding,
        host.getPeerCertificateDer()
      )
      this.scramUsedPlus = selected.mechanism === 'SCRAM-SHA-256-PLUS'
      this.scramVerified = false
      const pw = await this.resolvePassword(host)
      this.scramSession = new ScramSession({
        password: pw,
        gs2Header: selected.gs2Header,
        cbData: selected.cbData,
      })
      const clientFirst = this.scramSession.createClientFirstMessage()
      host.writePacket(
        host.encoder.begin().saslInitialResponse(selected.mechanism, clientFirst).flush()
      )
    } catch (err) {
      host.failStartup(err instanceof Error ? err : new Error(String(err)))
    }
  }
}
