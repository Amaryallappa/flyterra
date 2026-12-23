import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isInRange, istDate, istDays, istThisMonth, istThisWeek, istToday } from './istRange.ts'

// 26 Dec 2026, 01:00 in India, while it is still the 25th in UTC.
const justAfterMidnight = new Date('2026-12-25T19:30:00Z')

test('today starts and ends at midnight in India, not in UTC', () => {
  assert.deepEqual(istToday(justAfterMidnight), {
    start: '2026-12-25T18:30:00.000Z',
    end: '2026-12-26T18:30:00.000Z',
  })
})

test('the day changes at exactly midnight in India', () => {
  const lastMoment = istToday(new Date('2026-12-25T18:29:59.999Z'))
  const firstMoment = istToday(new Date('2026-12-25T18:30:00.000Z'))
  assert.equal(lastMoment.end, firstMoment.start)
})

test('a range holds its start and not its end, in the format the database returns', () => {
  const today = istToday(justAfterMidnight)
  assert.equal(isInRange('2026-12-25T18:30:00+00:00', today), true)
  assert.equal(isInRange('2026-12-26T18:29:59+00:00', today), true)
  assert.equal(isInRange('2026-12-26T18:30:00+00:00', today), false)
})

test('a week is Sunday to Saturday and holds seven days', () => {
  // 26 Dec 2026 is a Saturday, the last day of its week.
  assert.deepEqual(istThisWeek(justAfterMidnight), {
    start: '2026-12-19T18:30:00.000Z',
    end: '2026-12-26T18:30:00.000Z',
  })
  // The next day is a Sunday, so a new week begins.
  assert.deepEqual(istThisWeek(new Date('2026-12-26T18:30:00Z')), {
    start: '2026-12-26T18:30:00.000Z',
    end: '2027-01-02T18:30:00.000Z',
  })
})

test('a month runs to the first of the next one, across a year end', () => {
  assert.deepEqual(istThisMonth(justAfterMidnight), {
    start: '2026-11-30T18:30:00.000Z',
    end: '2026-12-31T18:30:00.000Z',
  })
})

test('the first hours of a month in India belong to that month', () => {
  // 1 Mar 2028, 00:30 in India; 29 Feb in UTC, in a leap year.
  assert.deepEqual(istThisMonth(new Date('2028-02-29T19:00:00Z')), {
    start: '2028-02-29T18:30:00.000Z',
    end: '2028-03-31T18:30:00.000Z',
  })
})

test('the next seven days start tomorrow', () => {
  assert.deepEqual(istDays(1, 7, justAfterMidnight), {
    start: '2026-12-26T18:30:00.000Z',
    end: '2027-01-02T18:30:00.000Z',
  })
})

test('a picked date covers that whole day', () => {
  assert.deepEqual(istDate('2026-12-31'), {
    start: '2026-12-30T18:30:00.000Z',
    end: '2026-12-31T18:30:00.000Z',
  })
})
