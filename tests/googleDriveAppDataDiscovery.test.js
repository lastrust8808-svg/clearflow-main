import test from 'node:test';
import assert from 'node:assert/strict';
import { googleDriveService } from '../src/services/google-drive.service.ts';

const filename = 'clear-flow-app-data.json';
async function withPages(t, pages, action) {
  const original = globalThis.fetch;
  const requests = [];
  globalThis.fetch = async (url, options) => {
    requests.push(new URL(url));
    assert.equal(options.headers.Authorization, 'Bearer fixture-only');
    assert.equal(requests.at(-1).searchParams.get('spaces'), 'appDataFolder');
    const page = pages.shift();
    assert.ok(page, 'unexpected Drive request');
    return { ok: page.ok !== false, json: async () => page };
  };
  t.after(() => { globalThis.fetch = original; });
  await action(requests);
  assert.equal(pages.length, 0);
}

test('legacy Drive recovery follows empty pages before deciding a workspace is absent', async t => {
  await withPages(t, [{ files: [], nextPageToken: 'next+page' }, { files: [{ id: 'saved-workspace' }] }], async requests => {
    assert.equal(await googleDriveService.findFileInAppDataFolder('fixture-only', filename), 'saved-workspace');
    assert.equal(requests[0].searchParams.get('pageToken'), null);
    assert.equal(requests[1].searchParams.get('pageToken'), 'next+page');
    assert.match(requests[0].searchParams.get('fields'), /nextPageToken/);
  });
});

test('an ambiguous legacy workspace never silently selects or overwrites a backup', async t => {
  await withPages(t, [{ files: [{ id: 'first' }], nextPageToken: 'next' }, { files: [{ id: 'second' }] }], async () => {
    await assert.rejects(googleDriveService.findFileInAppDataFolder('fixture-only', filename), /multiple/i);
  });
});

test('a complete empty search is the only successful absence result', async t => {
  await withPages(t, [{ files: [] }], async () => {
    assert.equal(await googleDriveService.findFileInAppDataFolder('fixture-only', filename), null);
  });
});

test('an incomplete search is not workspace absence', async t => {
  await withPages(t, [{ files: [], incompleteSearch: true }], async () => {
    await assert.rejects(googleDriveService.findFileInAppDataFolder('fixture-only', filename), /incomplete/i);
  });
});

test('a repeated pagination token fails closed rather than retrying indefinitely', async t => {
  await withPages(t, [{ files: [], nextPageToken: 'repeat' }, { files: [], nextPageToken: 'repeat' }], async () => {
    await assert.rejects(googleDriveService.findFileInAppDataFolder('fixture-only', filename), /pagination/i);
  });
});

test('a failed subsequent page cannot be mistaken for a complete search', async t => {
  await withPages(t, [{ files: [], nextPageToken: 'next' }, { ok: false }], async () => {
    await assert.rejects(googleDriveService.findFileInAppDataFolder('fixture-only', filename), /Failed to search/);
  });
});

test('malformed file identifiers fail closed', async t => {
  await withPages(t, [{ files: [{ id: '' }] }], async () => {
    await assert.rejects(googleDriveService.findFileInAppDataFolder('fixture-only', filename), /invalid/i);
  });
});
