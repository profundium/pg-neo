/**
 * Escapes a PostgreSQL SQL identifier by wrapping in double quotes and doubling
 * any embedded double-quote characters.
 */
export function escapeIdentifier(str: string): string {
  return `"${str.replace(/"/g, '""')}"`
}

/**
 * Escapes a PostgreSQL string literal using standard `'...'` quoting, or
 * ` E'...'` syntax when the string contains backslashes.
 */
export function escapeLiteral(str: string): string {
  let hasBackslash = false
  let escaped = "'"

  for (let i = 0; i < str.length; i++) {
    const ch = str[i]!
    if (ch === "'") {
      escaped += "''"
    } else if (ch === '\\') {
      escaped += '\\\\'
      hasBackslash = true
    } else {
      escaped += ch
    }
  }

  escaped += "'"
  return hasBackslash ? ` E${escaped}` : escaped
}
