# Security Policy

## Supported Versions

Only the current `0.1.x` release line receives security fixes:

| Version | Supported |
| ------- | --------- |
| `0.1.x` | Yes       |
| `< 0.1` | No        |

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Report security issues privately via [GitHub Private Vulnerability Reporting](https://github.com/profundium/pg-neo/security/advisories/new). Include:

- Affected package (`pg-neo`, `@pg-neo/compat`, `@pg-neo/protocol`, `@pg-neo/types`, or `@pg-neo/connection-string`) and version
- Node.js and PostgreSQL server versions
- A minimal reproduction or proof of concept
- Any relevant TLS/SCRAM/connection-string configuration (with credentials redacted)

## Security Scope

Reports are particularly welcome for:

- PostgreSQL wire protocol framing and parsing (`FrameReader`, message boundaries, integer/length checks)
- TLS negotiation, ALPN (`sslnegotiation: 'direct'`), and `sslmode` verification in `@pg-neo/connection-string`
- `SCRAM-SHA-256` and `SCRAM-SHA-256-PLUS` (`tls-server-end-point`) authentication and channel binding
- SQL escaping helpers (`escapeIdentifier`, `escapeLiteral`)
- Connection pool isolation, dirty-transaction cleanup, and result budget enforcement (`maxMessageSize`, `maxRows`, `maxResultBytes`, `maxQueueDepth`)
