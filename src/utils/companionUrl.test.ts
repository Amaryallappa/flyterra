import test from 'node:test'
import assert from 'node:assert/strict'
import { companionHttpUrl } from './companionUrl.ts'

test('keeps a normal address and drops the trailing slash', () => {
  assert.equal(companionHttpUrl('https://a.trycloudflare.com/'), 'https://a.trycloudflare.com')
})
test('accepts the shapes admins have entered', () => {
  assert.equal(companionHttpUrl('wss://a.example.com/ws'), 'https://a.example.com')
  assert.equal(companionHttpUrl('a.example.com'), 'https://a.example.com')
  assert.equal(companionHttpUrl('localhost:8000'), 'http://localhost:8000')
  assert.equal(companionHttpUrl('10.0.0.5:8000/'), 'https://10.0.0.5:8000')
})
test('refuses anything that is not a web address', () => {
  for (const bad of [null, '', '  ', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'https://u:p@a.example.com']) {
    assert.equal(companionHttpUrl(bad), null, String(bad))
  }
})
