import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  formatAcres, formatDateIST, formatDateTimeIST, formatDuration, formatINR, formatLitres, formatTimeIST,
  formatTimeRangeIST, toISTDateInput,
} from './format.ts'

test('money uses Indian grouping and never shows NaN', () => {
  assert.equal(formatINR(11915.86), '₹11,915.86')
  assert.equal(formatINR('1234567.5', { whole: true }), '₹12,34,568')
  assert.equal(formatINR(null), '—')
  assert.equal(formatINR('abc'), '—')
})

test('area always has two decimals', () => {
  assert.equal(formatAcres(2.5), '2.50 acres')
  assert.equal(formatAcres('3', { unit: false }), '3.00')
  assert.equal(formatAcres(undefined), '—')
})

test('minutes never round up to sixty', () => {
  assert.equal(formatDuration(119.7), '2h 0m')
  assert.equal(formatDuration(45), '45m')
})

test('a volume just under a litre does not read as 1000 ml', () => {
  assert.equal(formatLitres(999.6, 'ml'), '1.00 L')
  assert.equal(formatLitres(250, 'ml'), '250 ml')
  assert.equal(formatLitres(30), '30.00 L')
})

test('dates and times are shown in India, whatever the stored format', () => {
  assert.equal(formatDateTimeIST('2026-12-24T20:38:31Z'), '25 Dec 2026, 02:08 IST')
  assert.equal(formatDateTimeIST('2026-05-16 04:01:00+00'), '16 May 2026, 09:31 IST')
  assert.equal(formatTimeIST('2026-12-24T18:30:00Z', { suffix: false }), '00:00')
  assert.equal(formatTimeIST('2026-12-24T20:38:31Z', { seconds: true }), '02:08:31 IST')
  assert.equal(formatDateIST('2026-05-16'), '16 May 2026')
  assert.equal(formatDateIST('not a date'), '—')
})

test('a time range names the day once, unless it runs past midnight in India', () => {
  assert.equal(
    formatTimeRangeIST('2026-12-25T04:30:00Z', '2026-12-25T05:10:00Z'),
    '25 Dec 2026, 10:00 – 10:40 IST',
  )
  assert.equal(
    formatTimeRangeIST('2026-12-25T18:00:00Z', '2026-12-25T18:50:00Z'),
    '25 Dec 2026, 23:30 – 26 Dec 2026, 00:20 IST',
  )
})

test('the date input value is valid in every month', () => {
  for (let month = 1; month <= 12; month++) {
    const mm = String(month).padStart(2, '0')
    assert.equal(toISTDateInput(`2026-${mm}-14T20:00:00Z`), `2026-${mm}-15`)
  }
})
