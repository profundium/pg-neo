const ISO_REGEX =
  /^([+-])?P(?:([+-]?\d+)Y)?(?:([+-]?\d+)M)?(?:([+-]?\d+)D)?(?:T(?:([+-]?\d+)H)?(?:([+-]?\d+)M)?(?:([+-]?)(\d+)(?:\.(\d+))?S)?)?$/

const TIME_REGEX = /([+-]?)(\d+):(\d{2}):(\d{2})(?:\.(\d+))?/
const WORD_UNIT_REGEX =
  /([+-]?)(\d+)(?:\.(\d+))?\s+(years?|mons?|months?|days?|hours?|mins?|minutes?|secs?|seconds?)/gi
const SQL_YM_REGEX = /^([+-]?)(\d+)-(\d+)(?:\s+([+-]?)(\d+)(?=\s|$))?/
const SQL_DAYS_ONLY_REGEX = /^([+-]?)(\d+)(?=\s+\S|$)/

function parseFractionalMs(frac: string | undefined): number {
  if (!frac) return 0
  if (frac.length <= 3) {
    return Number.parseInt(frac.padEnd(3, '0'), 10)
  }
  return Number(`${frac.slice(0, 3)}.${frac.slice(3)}`)
}

function combineSeconds(seconds: number | undefined, milliseconds: number | undefined): number {
  const s = seconds ?? 0
  const ms = milliseconds ?? 0
  if (ms === 0) return s
  return Math.round((s * 1000 + ms) * 1000) / 1_000_000
}

function assignNonZero(target: PostgresInterval, key: IntervalKey, value: number): void {
  if (value !== 0 && Number.isFinite(value)) {
    target[key] = value
  }
}

type IntervalKey = 'years' | 'months' | 'days' | 'hours' | 'minutes' | 'seconds' | 'milliseconds'

/**
 * `pg` v8 (`postgres-interval`) compatible representation of a PostgreSQL `interval`.
 * Only non-zero fields are populated on the instance.
 */
export class PostgresInterval {
  declare years?: number | undefined
  declare months?: number | undefined
  declare days?: number | undefined
  declare hours?: number | undefined
  declare minutes?: number | undefined
  declare seconds?: number | undefined
  declare milliseconds?: number | undefined

  constructor(raw?: string) {
    if (raw) {
      parseIntoInterval(raw, this)
    }
  }

  toPostgres(): string {
    const parts: string[] = []
    if (this.years) {
      parts.push(`${this.years} ${Math.abs(this.years) === 1 ? 'year' : 'years'}`)
    }
    if (this.months) {
      parts.push(`${this.months} ${Math.abs(this.months) === 1 ? 'month' : 'months'}`)
    }
    if (this.days) {
      parts.push(`${this.days} ${Math.abs(this.days) === 1 ? 'day' : 'days'}`)
    }
    if (this.hours) {
      parts.push(`${this.hours} ${Math.abs(this.hours) === 1 ? 'hour' : 'hours'}`)
    }
    if (this.minutes) {
      parts.push(`${this.minutes} ${Math.abs(this.minutes) === 1 ? 'minute' : 'minutes'}`)
    }
    const totalSeconds = combineSeconds(this.seconds, this.milliseconds)
    if (totalSeconds !== 0) {
      parts.push(`${totalSeconds} ${Math.abs(totalSeconds) === 1 ? 'second' : 'seconds'}`)
    }
    return parts.length > 0 ? parts.join(' ') : '0'
  }

  toISO(): string {
    let datePart = ''
    if (this.years) datePart += `${this.years}Y`
    if (this.months) datePart += `${this.months}M`
    if (this.days) datePart += `${this.days}D`

    let timePart = ''
    if (this.hours) timePart += `${this.hours}H`
    if (this.minutes) timePart += `${this.minutes}M`
    const totalSeconds = combineSeconds(this.seconds, this.milliseconds)
    if (totalSeconds !== 0) timePart += `${totalSeconds}S`

    if (!datePart && !timePart) {
      return 'PT0S'
    }
    return `P${datePart}${timePart ? `T${timePart}` : ''}`
  }

  toISOString(): string {
    return this.toISO()
  }
}

function parseIntoInterval(raw: string, out: PostgresInterval): void {
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '0') {
    return
  }

  // ISO 8601 duration (e.g. P1Y2M3DT4H5M6.5S, PT0S, -P1DT2H)
  const isoMatch = ISO_REGEX.exec(trimmed)
  if (isoMatch !== null) {
    const globalSign = isoMatch[1] === '-' ? -1 : 1
    if (isoMatch[2]) assignNonZero(out, 'years', globalSign * Number.parseInt(isoMatch[2], 10))
    if (isoMatch[3]) assignNonZero(out, 'months', globalSign * Number.parseInt(isoMatch[3], 10))
    if (isoMatch[4]) assignNonZero(out, 'days', globalSign * Number.parseInt(isoMatch[4], 10))
    if (isoMatch[5]) assignNonZero(out, 'hours', globalSign * Number.parseInt(isoMatch[5], 10))
    if (isoMatch[6]) assignNonZero(out, 'minutes', globalSign * Number.parseInt(isoMatch[6], 10))
    if (isoMatch[8]) {
      const secSign = globalSign * (isoMatch[7] === '-' ? -1 : 1)
      assignNonZero(out, 'seconds', secSign * Number.parseInt(isoMatch[8], 10))
      assignNonZero(out, 'milliseconds', secSign * parseFractionalMs(isoMatch[9]))
    }
    return
  }

  // PostgreSQL verbose style ends with "ago" which negates all units
  const isAgo = /\bago$/i.test(trimmed)
  const agoSign = isAgo ? -1 : 1
  const body = isAgo ? trimmed.replace(/\s+ago$/i, '') : trimmed

  // Match word-based units (postgres & postgres_verbose styles)
  let matchedWord = false
  WORD_UNIT_REGEX.lastIndex = 0
  let wordMatch = WORD_UNIT_REGEX.exec(body)
  while (wordMatch !== null) {
    matchedWord = true
    const sign = agoSign * (wordMatch[1] === '-' ? -1 : 1)
    const intVal = Number.parseInt(wordMatch[2]!, 10)
    const frac = wordMatch[3]
    const unit = wordMatch[4]!.toLowerCase()

    if (unit.startsWith('year')) {
      assignNonZero(out, 'years', sign * intVal)
    } else if (unit.startsWith('mon')) {
      assignNonZero(out, 'months', sign * intVal)
    } else if (unit.startsWith('day')) {
      assignNonZero(out, 'days', sign * intVal)
    } else if (unit.startsWith('hour')) {
      assignNonZero(out, 'hours', sign * intVal)
    } else if (unit.startsWith('min')) {
      assignNonZero(out, 'minutes', sign * intVal)
    } else if (unit.startsWith('sec')) {
      assignNonZero(out, 'seconds', sign * intVal)
      assignNonZero(out, 'milliseconds', sign * parseFractionalMs(frac))
    }
    wordMatch = WORD_UNIT_REGEX.exec(body)
  }

  // Match SQL-standard year-month ("1-2" or "-1-2 3 04:05:06") or day-time ("-1 0:00:01") when no word units matched
  let sqlLeadingSign: 1 | -1 = 1
  if (!matchedWord) {
    const sqlMatch = SQL_YM_REGEX.exec(body)
    if (sqlMatch !== null) {
      const ymSign = agoSign * (sqlMatch[1] === '-' ? -1 : 1)
      sqlLeadingSign = sqlMatch[1] === '-' ? -1 : 1
      assignNonZero(out, 'years', ymSign * Number.parseInt(sqlMatch[2]!, 10))
      assignNonZero(out, 'months', ymSign * Number.parseInt(sqlMatch[3]!, 10))
      if (sqlMatch[5] !== undefined) {
        const daySignStr = sqlMatch[4]
        const daySign =
          agoSign * (daySignStr === '-' ? -1 : daySignStr === '+' ? 1 : sqlLeadingSign)
        assignNonZero(out, 'days', daySign * Number.parseInt(sqlMatch[5], 10))
      }
    } else {
      const daysOnlyMatch = SQL_DAYS_ONLY_REGEX.exec(body)
      if (daysOnlyMatch !== null) {
        sqlLeadingSign = daysOnlyMatch[1] === '-' ? -1 : 1
        assignNonZero(
          out,
          'days',
          agoSign * sqlLeadingSign * Number.parseInt(daysOnlyMatch[2]!, 10)
        )
      }
    }
  }

  // Match HH:MM:SS(.frac)? time portion (postgres & sql_standard styles)
  const timeMatch = TIME_REGEX.exec(body)
  if (timeMatch !== null) {
    const timeSignStr = timeMatch[1]
    const baseSign =
      timeSignStr === '-' ? -1 : timeSignStr === '+' ? 1 : !matchedWord ? sqlLeadingSign : 1
    const timeSign = agoSign * baseSign
    assignNonZero(out, 'hours', timeSign * Number.parseInt(timeMatch[2]!, 10))
    assignNonZero(out, 'minutes', timeSign * Number.parseInt(timeMatch[3]!, 10))
    assignNonZero(out, 'seconds', timeSign * Number.parseInt(timeMatch[4]!, 10))
    assignNonZero(out, 'milliseconds', timeSign * parseFractionalMs(timeMatch[5]))
  }
}

/** Parses a PostgreSQL `interval` text value into a `pg` v8 compatible `PostgresInterval`. */
export function parsePostgresInterval(raw: string): PostgresInterval {
  return new PostgresInterval(raw)
}
