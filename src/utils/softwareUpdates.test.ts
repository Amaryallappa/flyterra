import test from 'node:test'
import assert from 'node:assert/strict'
import { compareVersions, describeUnit, readManifest, storagePath, type UnitView } from './softwareUpdates.ts'

const good = {
  format: 'hecterra-release-v1', kind: 'station', board: 'revC', version: '2027.1.0',
  file: 'hecterra-station-revC-2027.1.0.bin', size: 1300000, sha256: 'ab'.repeat(32), signature: 'MEUC',
}

test('reads the file that tools/release.py writes', () => {
  const m = readManifest(JSON.stringify(good))
  assert.equal(m.version, '2027.1.0')
  assert.equal(storagePath(m), 'station/revC/2027.1.0-abababababab.bin')
  assert.equal(storagePath({ ...m, kind: 'drone', board: 'companion' }), 'drone/companion/2027.1.0-abababababab.tar.gz')
})
test('refuses other files', () => {
  assert.throws(() => readManifest('PK'), /cannot be read/)
  assert.throws(() => readManifest('null'), /does not belong/)
  assert.throws(() => readManifest('{"name":"x"}'), /does not belong/)
  for (const change of [{ kind: 'pump' }, { board: '../x' }, { version: '2027.1' }, { size: 0 }, { size: '5' }, { sha256: 'AB' }, { signature: '' }]) {
    assert.throws(() => readManifest(JSON.stringify({ ...good, ...change })), /incomplete/, JSON.stringify(change))
  }
})
test('compares versions as numbers', () => {
  assert.ok(compareVersions('2027.10.0', '2027.9.9') > 0)
  assert.ok(compareVersions('2026.12.1', '2027.1.0') < 0)
  assert.equal(compareVersions('2027.1.0', '2027.1.0'), 0)
})

const now = Date.parse('2026-12-24T12:00:00Z')
const minutesAgo = (m: number) => new Date(now - m * 60_000).toISOString()
const unit = (over: Partial<UnitView> = {}): UnitView => ({
  registered: true, running_version: '2026.12.1', checked_at: minutesAgo(2), answer: 'up to date', active: null, ...over,
})
const active = (state: 'requested' | 'downloading' | 'installing', ago = 1) =>
  ({ state, version: '2027.1.0', progress_pct: 40, updated_at: minutesAgo(ago) })

test('puts the state of a unit into words', () => {
  assert.equal(describeUnit(unit(), now).label, 'Up to date')
  assert.equal(describeUnit(unit({ registered: false }), now).label, 'Not registered')
  assert.equal(describeUnit(unit({ running_version: null }), now).label, 'No version yet')
  assert.equal(describeUnit(unit({ checked_at: minutesAgo(90) }), now).label, 'Offline')
  assert.deepEqual(describeUnit(unit({ answer: 'auto-update is off' }), now),
    { tone: 'neutral', label: 'No update due', detail: 'auto-update is off' })
})
test('says why an update waits', () => {
  const line = describeUnit(unit({ active: active('requested'), answer: 'waiting: booking 7 is in progress' }), now)
  assert.equal(line.detail, 'Waiting because booking 7 is in progress.')
  assert.match(describeUnit(unit({ active: active('requested'), checked_at: minutesAgo(90) }), now).detail!, /offline/)
  // an answer from before the request says nothing about it
  assert.match(describeUnit(unit({ active: active('requested') }), now).detail!, /every 10 minutes/)
})
test('shows progress, and silence', () => {
  assert.equal(describeUnit(unit({ active: active('downloading') }), now).detail, '40%')
  assert.equal(describeUnit(unit({ active: active('installing') }), now).label, 'Installing 2027.1.0')
  assert.equal(describeUnit(unit({ active: active('installing', 45) }), now).label, '2027.1.0: no word')
})
