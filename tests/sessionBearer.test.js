import test from 'node:test';
import assert from 'node:assert/strict';
import { readSessionBearer } from '../server/routes/auth.js';

test('identity verification accepts the exact Google session bearer issued by the server', () => {
  const token = 'cfg_' + 'a'.repeat(43);
  assert.equal(readSessionBearer('Bearer ' + token), token);
  assert.equal(readSessionBearer('bearer ' + token), token);
});

test('identity verification and logout accept a secure email session bearer', () => {
  const token = 'b'.repeat(43);
  assert.equal(readSessionBearer('Bearer ' + token), token);
});

test('identity verification rejects missing, malformed and ambiguous bearer headers', () => {
  for (const header of [undefined, '', 'Bearer', 'Bearer ', 'Basic token', 'Bearer a b', 'Bearer a, Bearer b']) {
    assert.equal(readSessionBearer(header), undefined);
  }
});
