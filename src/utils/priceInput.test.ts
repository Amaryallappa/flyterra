import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parsePrice } from './priceInput.ts'

const limits = { min: 0, max: 100_000 }
test('accepts ordinary prices', () => {
  assert.deepEqual(parsePrice(' 452 ', limits), { value: 452 })
  assert.deepEqual(parsePrice('450.50', limits), { value: 450.5 })
  assert.deepEqual(parsePrice('0', limits), { value: 0 })
})
test('refuses what would give a wrong bill', () => {
  for (const bad of ['', '  ', 'abc', '1e5', '-1', '100001', '1.234', '4,500']) {
    assert.ok('problem' in parsePrice(bad, limits), bad)
  }
  assert.ok('problem' in parsePrice('0', { ...limits, aboveZero: true }))
})
