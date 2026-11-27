import type { CronExpression } from './contracts.ts'

interface FieldSpec {
  readonly name: string
  readonly min: number
  readonly max: number
}

const FIELDS: readonly FieldSpec[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12 },
  { name: 'day of week', min: 0, max: 7 },
]

function parseNumber(text: string, spec: FieldSpec, source: string): number {
  if (!/^\d+$/.test(text)) throw new SyntaxError(`Invalid cron "${source}": "${text}" is not a number in the ${spec.name} field.`)
  const value = Number(text)
  if (value < spec.min || value > spec.max) throw new SyntaxError(`Invalid cron "${source}": ${value} is outside ${spec.min}-${spec.max} in the ${spec.name} field.`)
  return value
}

/** One field: a comma list of `*`, `n`, `a-b`, each optionally followed by `/step`. */
function parseField(text: string, spec: FieldSpec, source: string): Set<number> {
  const values = new Set<number>()
  for (const part of text.split(',')) {
    if (part === '') throw new SyntaxError(`Invalid cron "${source}": empty list item in the ${spec.name} field.`)
    const [range, stepText, extra] = part.split('/')
    if (extra !== undefined || range === undefined) throw new SyntaxError(`Invalid cron "${source}": bad step in the ${spec.name} field.`)
    let step = 1
    if (stepText !== undefined) {
      if (!/^\d+$/.test(stepText) || Number(stepText) < 1) throw new SyntaxError(`Invalid cron "${source}": step "${stepText}" must be a positive number.`)
      step = Number(stepText)
    }
    let from: number
    let to: number
    if (range === '*') {
      from = spec.min
      to = spec.max
    } else if (range.includes('-')) {
      const [a, b, more] = range.split('-')
      if (a === undefined || b === undefined || more !== undefined) throw new SyntaxError(`Invalid cron "${source}": bad range "${range}" in the ${spec.name} field.`)
      from = parseNumber(a, spec, source)
      to = parseNumber(b, spec, source)
      if (from > to) throw new SyntaxError(`Invalid cron "${source}": range ${from}-${to} is backwards in the ${spec.name} field.`)
    } else {
      from = parseNumber(range, spec, source)
      // "5/10" means 5-max stepping by 10.
      to = stepText === undefined ? from : spec.max
    }
    for (let value = from; value <= to; value += step) values.add(value)
  }
  return values
}

/** Parses a 5-field cron expression: minute hour day-of-month month day-of-week. Supports lists, ranges and steps. */
export function parseCron(source: string): CronExpression {
  const parts = source.trim().split(/\s+/)
  if (parts.length !== 5) throw new SyntaxError(`Invalid cron "${source}": expected 5 fields (minute hour day-of-month month day-of-week), got ${parts.length}.`)
  const [minute, hour, dom, month, dow] = parts as [string, string, string, string, string]
  const weekdays = parseField(dow, FIELDS[4] as FieldSpec, source)
  if (weekdays.delete(7)) weekdays.add(0)
  return {
    source: parts.join(' '),
    minutes: parseField(minute, FIELDS[0] as FieldSpec, source),
    hours: parseField(hour, FIELDS[1] as FieldSpec, source),
    daysOfMonth: parseField(dom, FIELDS[2] as FieldSpec, source),
    months: parseField(month, FIELDS[3] as FieldSpec, source),
    daysOfWeek: weekdays,
    restrictsDayOfMonth: dom !== '*',
    restrictsDayOfWeek: dow !== '*',
  }
}

/** Whether the calendar day matches. Like Vixie cron, restricting both day fields means either may match. */
function dayMatches(cron: CronExpression, day: Temporal.ZonedDateTime): boolean {
  const byMonthDay = cron.daysOfMonth.has(day.day)
  const byWeekday = cron.daysOfWeek.has(day.dayOfWeek % 7)
  if (cron.restrictsDayOfMonth && cron.restrictsDayOfWeek) return byMonthDay || byWeekday
  return byMonthDay && byWeekday
}

/** True when the minute of `at` (in its own zone) matches every field. */
export function cronMatches(cron: CronExpression, at: Temporal.ZonedDateTime): boolean {
  return cron.months.has(at.month) && dayMatches(cron, at) && cron.hours.has(at.hour) && cron.minutes.has(at.minute)
}

const MAX_STEPS = 200_000

/**
 * The first minute strictly after `from` that matches, evaluated in `timeZone` (DST aware: a minute
 * that does not exist on a spring-forward day never matches, one that exists twice matches twice).
 * Skips whole months, days and hours that cannot match.
 */
export function nextCronRun(cron: CronExpression, from: Temporal.Instant, timeZone: string): Temporal.ZonedDateTime {
  let at = from.toZonedDateTimeISO(timeZone).round({ smallestUnit: 'minute', roundingMode: 'floor' }).add({ minutes: 1 })
  for (let steps = 0; steps < MAX_STEPS; steps++) {
    if (!cron.months.has(at.month)) {
      at = at.add({ months: 1 }).with({ day: 1 }).startOfDay()
    } else if (!dayMatches(cron, at)) {
      at = at.add({ days: 1 }).startOfDay()
    } else if (!cron.hours.has(at.hour)) {
      at = at.add({ minutes: 60 - at.minute })
    } else if (!cron.minutes.has(at.minute)) {
      at = at.add({ minutes: 1 })
    } else {
      return at
    }
  }
  throw new RangeError(`Cron "${cron.source}" has no run in the searched range (an impossible date such as 31 February?).`)
}
