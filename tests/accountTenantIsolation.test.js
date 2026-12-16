import test from 'node:test';
import assert from 'node:assert/strict';
import { installGoogleSessionFixture } from './helpers/googleSessionFixture.js';
import { requireAccountAccess } from '../server/middleware/accountAuthorization.js';

function response() {
  return { statusCode: 200, body: null,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; } };
}
function request(accountId, token) {
  return { params: { accountId }, get(name) { return name === 'authorization' ? 'Bearer ' + token : ''; } };
}
async function verify(accountId, token) {
  const req = request(accountId, token), res = response();
  let allowed = false;
  await requireAccountAccess(req, res, () => { allowed = true; });
  return { allowed, res, req };
}

test('verified Google session can access its own account, not another tenant', async t => {
  const fixture = installGoogleSessionFixture(t);
  const alice = fixture.token('alice@example.com');
  const bob = fixture.token('bob@example.com');
  assert.equal((await verify('google:alice@example.com', alice)).allowed, true);
  const denied = await verify('google:bob@example.com', alice);
  assert.equal(denied.allowed, false);
  assert.equal(denied.res.statusCode, 403);
  assert.equal((await verify('google:bob@example.com', bob)).allowed, true);
  assert.equal((await verify('local:alice@example.com', alice)).res.statusCode, 401);
});

test('unknown ClearFlow Google session is denied even when an account exists', async t => {
  installGoogleSessionFixture(t);
  const denied = await verify('google:alice@example.com', 'cfg_' + 'z'.repeat(43));
  assert.equal(denied.allowed, false);
  assert.equal(denied.res.statusCode, 401);
});

test('identity store errors fail closed', async t => {
  const fixture = installGoogleSessionFixture(t);
  fixture.setUnavailable(true);
  const denied = await verify('google:alice@example.com', fixture.token('alice@example.com'));
  assert.equal(denied.allowed, false);
  assert.equal(denied.res.statusCode, 503);
});
