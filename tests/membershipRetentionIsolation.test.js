import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';

const source = readFileSync(new URL('../src/services/membershipDraft.service.ts', import.meta.url), 'utf8');
const code = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
const api = {};
new Function('exports', 'require', code)(api, (id) => {
  if (id === '../data/mockData') return { coreMockData: {} };
  throw new Error('Unexpected dependency: ' + id);
});

const acceptance = {
  acceptedAt: '2026-12-16T12:00:00Z',
  signerName: 'Synthetic Member',
  membershipCommitmentAccepted: true,
};

function workspace() {
  return {
    user: { id: 'test-member', email: 'member@example.test', name: 'Synthetic Member' },
    entities: [{ id: 'personal', type: 'Personal' }, { id: 'business', type: 'LLC' }, { id: 'trust', type: 'Trust/Estate' }],
    coreDataSnapshot: {
      entities: [{ id: 'personal' }, { id: 'business' }, { id: 'trust' }],
      ledgerAccounts: [{ id: 'business-ledger', entityId: 'business', name: 'ClearFlow Customer Receivable', balance: 850 }],
      treasuryAccounts: [{ id: 'trust-reserve', entityId: 'trust', name: 'ClearFlow Trust Reserve' }],
      assets: [{ id: 'business-asset', entityId: 'business', name: 'ClearFlow Software License' }],
      instruments: [
        { id: 'trust-note', entityId: 'trust', title: 'ClearFlow Note', notes: 'Third party contract' },
        { id: 'business-note', entityId: 'business', title: 'Existing note', notes: 'Includes platform-retained security agreement support as a reference' },
      ],
      documents: [{ id: 'business-document', entityId: 'business', title: 'Existing signed invoice' }],
      journalEntries: [{ id: 'business-entry', entityId: 'business', amount: 850 }],
      tokens: [{ id: 'trust-token', entityId: 'trust' }],
      workspaceSettings: {},
    },
  };
}

test('membership acceptance and repeated retention preserve every pre-existing entity record', () => {
  const original = workspace();
  const originalSnapshot = structuredClone(original.coreDataSnapshot);
  const accepted = api.applyClearFlowRetentionRecords(original, acceptance);
  const repeated = api.applyClearFlowRetentionRecords(accepted, acceptance);
  for (const bucket of ['ledgerAccounts', 'treasuryAccounts', 'assets', 'instruments', 'documents', 'journalEntries', 'tokens']) {
    for (const record of originalSnapshot[bucket]) {
      assert.deepEqual(accepted.coreDataSnapshot[bucket].find(x => x.id === record.id), record, bucket + ': ' + record.id);
      assert.deepEqual(repeated.coreDataSnapshot[bucket].find(x => x.id === record.id), record, bucket + ': ' + record.id);
    }
    assert.equal(repeated.coreDataSnapshot[bucket].length, accepted.coreDataSnapshot[bucket].length, 'Duplicate records in ' + bucket);
  }
  assert.deepEqual(original.coreDataSnapshot, originalSnapshot, 'Original data mutated');
  assert.equal(accepted.user.clearflowAgreementReceipt.cashValue, 0);
  assert.equal(accepted.user.clearflowAgreementReceipt.recognizedReceivableValue, 0);
  assert.ok(api.hasClearFlowRetentionPackage(repeated));
});

test('terms-only acceptance does not remove existing business or trust records', () => {
  const original = workspace();
  const accepted = api.applyClearFlowRetentionRecords(original, { ...acceptance, membershipCommitmentAccepted: false });
  for (const bucket of ['ledgerAccounts', 'treasuryAccounts', 'assets', 'instruments', 'journalEntries']) {
    assert.deepEqual(accepted.coreDataSnapshot[bucket], original.coreDataSnapshot[bucket], bucket);
  }
});

test('a new customer agreement copy belongs to the personal workspace, not the first listed business', () => {
  const data = workspace();
  data.entities.reverse();
  data.coreDataSnapshot.entities.reverse();
  const accepted = api.applyClearFlowRetentionRecords(data, acceptance);
  const generated = accepted.coreDataSnapshot.documents.filter(d => d.id !== 'business-document');
  assert.equal(generated.length, 5);
  assert.ok(generated.every(d => d.entityId === 'personal'));
  assert.ok(accepted.coreDataSnapshot.ledgerAccounts.filter(a => a.id !== 'business-ledger').every(a => a.entityId === 'personal'));
});

test('an existing retained agreement is not silently moved to another entity during refresh', () => {
  const data = workspace();
  data.entities = data.entities.filter(e => e.id !== 'personal');
  data.coreDataSnapshot.entities = data.coreDataSnapshot.entities.filter(e => e.id !== 'personal');
  const accepted = api.applyClearFlowRetentionRecords(data, acceptance);
  accepted.entities.unshift({ id: 'personal', type: 'Personal' });
  accepted.coreDataSnapshot.entities.unshift({ id: 'personal', type: 'individual' });
  const refreshed = api.applyClearFlowRetentionRecords(accepted, acceptance);
  const generated = refreshed.coreDataSnapshot.documents.filter(d => d.id !== 'business-document');
  assert.equal(generated.length, 5);
  assert.ok(generated.every(d => d.entityId === 'business'));
});
