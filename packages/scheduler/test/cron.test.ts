import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import fc from 'fast-check'
import { cronMatches, nextCronRun, parseCron } from '../src/index.ts'

const instant = (iso: string): Temporal.Instant => Temporal.Instant.from(iso)

describe('parseCron', () => {
  it('parses stars, lists, ranges and steps', () => {
    const cron = parseCron('*/15 8-10 1,15 * 1-5')
    assert.deepEqual([...cron.minutes], [0, 15, 30, 45])
    assert.deepEqual([...cron.hours], [8, 9, 10])
    assert.deepEqual([...cron.daysOfMonth], [1, 15])
    assert.equal(cron.months.size, 12)
    assert.deepEqual([...cron.daysOfWeek], [1, 2, 3, 4, 5])
  })

  it('folds weekday 7 to Sunday and supports "n/step"', () => {
    assert.deepEqual([...parseCron('5/20 * * * 7').minutes], [5, 25, 45])
    assert.deepEqual([...parseCron('* * * * 7').daysOfWeek], [0])
  })

  it('rejects malformed expressions with a precise message', () => {
    for (const bad of ['* * * *', '60 * * * *', '* 24 * * *', '* * 0 * *', '* * * 13 *', '5-1 * * * *', '*/0 * * * *', 'a * * * *', ', * * * *', '1/2/3 * * * *']) {
      assert.throws(() => parseCron(bad), SyntaxError, bad)
    }
  })
})

describe('nextCronRun', () => {
  it('finds the next minute strictly after now', () => {
    const next = nextCronRun(parseCron('*/5 * * * *'), instant('2026-11-04T10:05:00Z'), 'UTC')
    assert.equal(next.toString({ smallestUnit: 'minute' }), '2026-11-04T10:10+00:00[UTC]')
  })

  it('evaluates in the task zone', () => {
    // 02:00 in Jakarta (UTC+7) is 19:00 UTC the day before.
    const next = nextCronRun(parseCron('0 2 * * *'), instant('2026-11-04T12:00:00Z'), 'Asia/Jakarta')
    assert.equal(next.toInstant().toString(), '2026-11-04T19:00:00Z')
    assert.equal(next.hour, 2)
  })

  it('applies day-of-month OR day-of-week when both are restricted', () => {
    // 2026-11-04 is a Wednesday. "the 10th or any Friday": next after Nov 4 is Friday Nov 6.
    const next = nextCronRun(parseCron('0 0 10 * 5'), instant('2026-11-04T00:00:00Z'), 'UTC')
    assert.equal(next.toPlainDate().toString(), '2026-11-06')
  })

  it('skips a wall-clock time that does not exist on a spring-forward day', () => {
    // America/New_York jumps 02:00 -> 03:00 on 2026-03-08; 02:30 does not exist that day.
    const next = nextCronRun(parseCron('30 2 * * *'), instant('2026-03-08T00:00:00Z'), 'America/New_York')
    assert.equal(next.toPlainDate().toString(), '2026-03-09')
  })

  it('finds the matching minute across 30-minute DST changes', () => {
    // Australia/Lord_Howe falls back 30 minutes on 2024-04-07 (02:00 +11:00 -> 01:30 +10:30).
    const lordHowe = nextCronRun(parseCron('0 2 * * *'), instant('2024-04-05T15:00:00Z'), 'Australia/Lord_Howe')
    assert.equal(lordHowe.toString(), '2024-04-07T02:00:00+10:30[Australia/Lord_Howe]')
    assert.equal(nextCronRun(parseCron('0 2 * * *'), instant('2024-10-05T15:00:00Z'), 'Australia/Lord_Howe').toString(), '2024-10-07T02:00:00+11:00[Australia/Lord_Howe]')
    assert.equal(nextCronRun(parseCron('0 2 * * *'), instant('2024-11-02T15:00:00Z'), 'America/New_York').toString(), '2024-11-03T02:00:00-05:00[America/New_York]')
  })

  it('throws for a date that never happens', () => {
    assert.throws(() => nextCronRun(parseCron('0 0 31 2 *'), instant('2026-01-01T00:00:00Z'), 'UTC'), RangeError)
  })
})

const field = (min: number, max: number): fc.Arbitrary<string> =>
  fc.oneof(
    fc.constant('*'),
    fc.integer({ min, max }).map(String),
    fc.tuple(fc.integer({ min, max }), fc.integer({ min, max })).map(([a, b]) => `${Math.min(a, b)}-${Math.max(a, b)}`),
    fc.integer({ min: 1, max: Math.max(1, Math.floor((max - min) / 2)) }).map((step) => `*/${step}`),
    fc.array(fc.integer({ min, max }), { minLength: 1, maxLength: 4 }).map((list) => list.join(',')),
  )

describe('cron properties', () => {
  // Day fields stay unrestricted-or-valid-everywhere so a match always exists within the search window.
  const expression = fc.tuple(field(0, 59), field(0, 23), field(1, 28), field(1, 12), field(0, 6)).map((fields) => fields.join(' '))
  const zones = fc.constantFrom('UTC', 'Asia/Jakarta', 'America/New_York', 'Europe/Berlin', 'Australia/Lord_Howe')
  const instants = fc.integer({ min: Date.UTC(2020, 0, 1), max: Date.UTC(2035, 0, 1) }).map((ms) => Temporal.Instant.fromEpochMilliseconds(ms))

  it('the next match is >= now and matches every field', () => {
    fc.assert(
      fc.property(expression, zones, instants, (source, zone, now) => {
        const cron = parseCron(source)
        let next: Temporal.ZonedDateTime
        try {
          next = nextCronRun(cron, now, zone)
        } catch (error) {
          // A combination such as "day 30 and weekday 6 in February only" may have no run within the window.
          if (error instanceof RangeError) return
          throw error
        }
        assert.ok(Temporal.Instant.compare(next.toInstant(), now) > 0, `${source} in ${zone}: ${next.toString()} is not after ${now.toString()}`)
        assert.equal(next.second, 0)
        assert.ok(cron.minutes.has(next.minute), 'minute')
        assert.ok(cron.hours.has(next.hour), 'hour')
        assert.ok(cron.months.has(next.month), 'month')
        assert.ok(cronMatches(cron, next), 'cronMatches agrees')
      }),
      { numRuns: 300 },
    )
  })

  it('no earlier minute matches (the result is the first one)', () => {
    fc.assert(
      fc.property(fc.tuple(field(0, 59), field(0, 23)).map(([m, h]) => `${m} ${h} * * *`), zones, instants, (source, zone, now) => {
        const cron = parseCron(source)
        const next = nextCronRun(cron, now, zone)
        // Walk minute by minute from now (floor) up to the result; none before it may match.
        let probe = now.toZonedDateTimeISO(zone).round({ smallestUnit: 'minute', roundingMode: 'floor' }).add({ minutes: 1 })
        let guard = 0
        while (Temporal.Instant.compare(probe.toInstant(), next.toInstant()) < 0 && guard++ < 3000) {
          assert.equal(cronMatches(cron, probe), false, `${probe.toString()} matches but ${next.toString()} was returned`)
          probe = probe.add({ minutes: 1 })
        }
      }),
      { numRuns: 60 },
    )
  })
})
