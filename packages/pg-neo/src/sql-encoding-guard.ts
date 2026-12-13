const UNSUPPORTED_ENCODING_PATTERNS = {
  // Matches `SET [SESSION|LOCAL] client_encoding (=|TO) <val>` (optionally quoted identifier)
  setClientEncoding:
    /(?:^|;)\s*set\s+(?:(?:session|local)\s+)?(?:"?client_encoding"?)\s*(?:=|to)\s*([^\s;]+)/gi,
  // Matches `SET NAMES <val>`
  setNames: /(?:^|;)\s*set\s+names\s+([^\s;]+)/gi,
  // Matches `set_config('client_encoding', <val>, ...)`
  setConfig: /\bset_config\s*\(\s*(__S\d+__)\s*,\s*([^,)]+)/gi,
} as const

const MAY_CHANGE_ENCODING_RE =
  /client_encoding|set_config|\bset(?:\s|\/\*[\s\S]*?\*\/|--[^\r\n]*[\r\n])+names\b/i

/** Fast pre-check for SQL statements that may mutate `client_encoding`. */
export function mayModifyClientEncoding(sql: string): boolean {
  return MAY_CHANGE_ENCODING_RE.test(sql)
}

/** Returns true when a PostgreSQL `client_encoding` value selects UTF-8. */
export function isSupportedClientEncoding(encoding: string): boolean {
  const norm = encoding.trim().toUpperCase()
  return norm === 'UTF8' || norm === 'UTF-8' || norm === 'UNICODE'
}

/** Looks like a multi-statement SQL string (ignoring trailing whitespace/semicolon). */
export function hasMultipleStatements(sql: string): boolean {
  const semi = sql.indexOf(';')
  if (semi === -1) return false
  const trimmed = sql.trim()
  const trimmedSemi = trimmed.indexOf(';')
  return trimmedSemi !== -1 && trimmedSemi < trimmed.length - 1
}

function stripSqlCommentsAndLiterals(sql: string): { stripped: string; literals: string[] } {
  const literals: string[] = []
  let stripped = ''
  let i = 0
  const len = sql.length

  while (i < len) {
    const ch = sql[i]!

    if (ch === '-' && sql[i + 1] === '-') {
      i += 2
      while (i < len && sql[i] !== '\n' && sql[i] !== '\r') i++
      stripped += ' '
      continue
    }

    if (ch === '/' && sql[i + 1] === '*') {
      let depth = 1
      i += 2
      while (i < len && depth > 0) {
        if (sql[i] === '/' && sql[i + 1] === '*') {
          depth++
          i += 2
        } else if (sql[i] === '*' && sql[i + 1] === '/') {
          depth--
          i += 2
        } else {
          i++
        }
      }
      stripped += ' '
      continue
    }

    if ((ch === 'e' || ch === 'E') && sql[i + 1] === "'") {
      const parsed = readQuotedLiteral(sql, i + 2, true)
      i = parsed.nextIndex
      literals.push(parsed.value)
      stripped += ` __S${literals.length - 1}__ `
      continue
    }

    if (ch === "'") {
      const parsed = readQuotedLiteral(sql, i + 1, false)
      i = parsed.nextIndex
      literals.push(parsed.value)
      stripped += ` __S${literals.length - 1}__ `
      continue
    }

    if (ch === '$') {
      const openMatch = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i))
      if (openMatch) {
        const delim = openMatch[0]
        const start = i + delim.length
        const end = sql.indexOf(delim, start)
        if (end !== -1) {
          literals.push(sql.slice(start, end))
          stripped += ` __S${literals.length - 1}__ `
          i = end + delim.length
          continue
        }
      }
    }

    stripped += ch
    i++
  }

  return { stripped, literals }
}

function readQuotedLiteral(
  sql: string,
  startIndex: number,
  allowBackslashEscape: boolean
): { value: string; nextIndex: number } {
  let i = startIndex
  let value = ''
  const len = sql.length

  while (i < len) {
    const c = sql[i]!
    if (allowBackslashEscape && c === '\\' && i + 1 < len) {
      value += sql[i + 1]
      i += 2
      continue
    }
    if (c === "'") {
      if (sql[i + 1] === "'") {
        value += "'"
        i += 2
        continue
      }
      i++
      break
    }
    value += c
    i++
  }

  return { value, nextIndex: i }
}

function resolveEncodingToken(
  token: string,
  literals: readonly string[],
  values: readonly unknown[] | undefined,
  allowBareDefault: boolean
): string | undefined {
  const trimmed = token.trim()
  const litMatch = /^__S(\d+)__$/.exec(trimmed)
  if (litMatch) {
    return literals[Number(litMatch[1])]
  }
  const paramMatch = /^\$(\d+)$/.exec(trimmed)
  if (paramMatch) {
    const val = values?.[Number(paramMatch[1]) - 1]
    return typeof val === 'string' ? val : undefined
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/""/g, '"')
  }
  if (/^[A-Za-z_][A-Za-z0-9_-]*$/.test(trimmed)) {
    if (allowBareDefault && trimmed.toUpperCase() === 'DEFAULT') {
      return undefined
    }
    return trimmed
  }
  return undefined
}

/**
 * Scans SQL text (ignoring comments and non-matching literals) for attempts to switch
 * `client_encoding` to a non-UTF8 charset, returning the offending encoding if found.
 */
export function findUnsupportedClientEncodingInSql(
  sql: string,
  values?: readonly unknown[]
): string | undefined {
  if (!MAY_CHANGE_ENCODING_RE.test(sql)) {
    return undefined
  }
  const { stripped, literals } = stripSqlCommentsAndLiterals(sql)

  for (const m of stripped.matchAll(UNSUPPORTED_ENCODING_PATTERNS.setClientEncoding)) {
    const val = resolveEncodingToken(m[1]!, literals, values, true)
    if (val !== undefined && !isSupportedClientEncoding(val)) {
      return val
    }
  }

  for (const m of stripped.matchAll(UNSUPPORTED_ENCODING_PATTERNS.setNames)) {
    const val = resolveEncodingToken(m[1]!, literals, values, true)
    if (val !== undefined && !isSupportedClientEncoding(val)) {
      return val
    }
  }

  for (const m of stripped.matchAll(UNSUPPORTED_ENCODING_PATTERNS.setConfig)) {
    const settingName = resolveEncodingToken(m[1]!, literals, values, false)?.trim().toLowerCase()
    if (settingName !== 'client_encoding') {
      continue
    }
    const val = resolveEncodingToken(m[2]!, literals, values, false)
    if (val !== undefined && !isSupportedClientEncoding(val)) {
      return val
    }
  }

  return undefined
}
