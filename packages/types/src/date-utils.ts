export interface CalendarDateParts {
  /** Astronomical year: `<= 0` is BC (1 BC = 0). */
  year: number
  /** 1-based month. */
  month: number
  day: number
  hour: number
  minute: number
  second: number
  millisecond: number
}

/**
 * Builds a local (`utc = false`) or UTC `Date` from calendar fields; `month` is 1-based.
 * Starts from `new Date(0)` and uses `setFullYear` / `setUTCFullYear`, because the `Date`
 * constructor maps years 0–99 to 1900–1999 and would corrupt early PostgreSQL dates.
 */
export function buildJsDate(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  ms: number,
  utc: boolean
): Date {
  const d = new Date(0)
  if (utc) {
    d.setUTCFullYear(year, month - 1, day)
    d.setUTCHours(hour, minute, second, ms)
  } else {
    d.setFullYear(year, month - 1, day)
    d.setHours(hour, minute, second, ms)
  }
  return d
}

/** Reads the calendar fields of `date` in UTC (`utc = true`) or local time (`utc = false`). */
export function formatCalendarDateParts(date: Date, utc: boolean): CalendarDateParts {
  if (utc) {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
      second: date.getUTCSeconds(),
      millisecond: date.getUTCMilliseconds(),
    }
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    millisecond: date.getMilliseconds(),
  }
}
