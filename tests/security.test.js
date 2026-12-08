import test from 'node:test';
import assert from 'node:assert/strict';
import { installGoogleSessionFixture } from './helpers/googleSessionFixture.js';
import { requireAccountAccess, requireInternalLedgerAuthorization } from '../server/middleware/accountAuthorization.js';

function response() {
  return {
    code: null, body: null,
    status(code) { this.code = code; return this; },
    json(body) { this.body = body; return this; },
  };
}
test('storage denies missing bearer token', async () => {
  const res = response();
  await requireAccountAccess({ params: { accountId: 'google:user@example.com' }, get: () => '' }, res, () => assert.fail('must not authorize'));
  assert.equal(res.code, 401);
});
test('storage rejects unsupported local account IDs pending migration', async () => {
  const res = response();
  await requireAccountAccess({ params: { accountId: 'local-user' }, get: () => 'Bearer fake' }, res, () => assert.fail('must not authorize'));
  assert.equal(res.code, 403);
});
test('internal ledger ingestion denies browser requests', () => {
  const res = response();
  requireInternalLedgerAuthorization({}, res);
  assert.equal(res.code, 403);
});

test('storage rejects a valid Google session for another tenant', async t => {
  const fixture = installGoogleSessionFixture(t, ['other@example.com']);
  const res = response();
  await requireAccountAccess(
    { params: { accountId: 'google:owner@example.com' }, get: () => 'Bearer ' + fixture.token('other@example.com') },
    res,
    () => assert.fail('cross-tenant access must be denied'),
  );
  assert.equal(res.code, 403);
});
test('storage permits a matching verified Google session', async t => {
  const fixture = installGoogleSessionFixture(t, ['owner@example.com']);
  const res = response();
  let allowed = false;
  await requireAccountAccess(
    { params: { accountId: 'google:owner@example.com' }, get: () => 'Bearer ' + fixture.token('owner@example.com') },
    res,
    () => { allowed = true; },
  );
  assert.equal(allowed, true);
});
