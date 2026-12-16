import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { readFileSync } from 'node:fs';

const source = name => readFileSync(new URL('../src/services/' + name + '.service.ts', import.meta.url), 'utf8');
const loaded = new Map();
const walletWindow = {};
function load(name) {
  if (loaded.has(name)) return loaded.get(name);
  const exports = {};
  loaded.set(name, exports);
  const code = ts.transpileModule(source(name).replaceAll('import.meta.env', '({})'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', 'window', code)(exports, path => {
    assert.match(path, /^\.\/\w+\.service$/);
    return load(path.slice(2, -8));
  }, walletWindow);
  return exports;
}
const client = load('settlementExecution');
const session = load('storageSession');
const gate = load('settlementReleaseGate');
const wallet = load('walletExecution');
const token = 'cfg_' + 'a'.repeat(43);
const accountId = 'google:test@example.test';
const payload = { entityId: 'entity-1', paymentId: 'payment-1', settlementId: 'settlement-1', amount: 42, currency: 'USD', direction: 'outgoing', method: 'ach', vendorInstruction: { routingNumber: '000000000', accountNumber: '00000000' } };
const receipt = {
  durable: true, ...payload, id: 'reservation-1', executionReference: 'ref-1',
  processorStatus: 'queued', verificationStatus: 'pending', executionMode: 'staged',
  liveExecution: false, simulatedProcessing: false, externalStatus: 'staged',
};
function signIn(t) {
  session.setStorageAccessToken(token, accountId);
  t.after(() => session.setStorageAccessToken(null));
}

test('settlement reservation fails closed without a verified session, for offline and rejected requests', async t => {
  session.setStorageAccessToken(null);
  const fetch = t.mock.method(globalThis, 'fetch', async () => { throw Error('offline'); });
  await assert.rejects(client.executeSettlementProcessing(payload));
  assert.equal(fetch.mock.callCount(), 0);
  signIn(t);
  await assert.rejects(client.executeSettlementProcessing(payload));
  for (const status of [401, 403, 503]) {
    fetch.mock.mockImplementation(async () => new Response('{}', { status }));
    await assert.rejects(client.executeSettlementProcessing(payload));
  }
});

test('reservation uses authenticated request and rejects bogus, cross-entity and premature success receipts', async t => {
  signIn(t);
  const fetch = t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(url, /\/api\/erp\/settlements\/execute$/);
    assert.equal(init.headers.Authorization, 'Bearer ' + token);
    assert.equal(init.headers['x-clearflow-account-id'], accountId);
    assert.equal(init.cache, 'no-store');
    assert.deepEqual(JSON.parse(init.body), payload);
    return Response.json({ success: true, execution: receipt });
  });
  assert.equal((await client.executeSettlementProcessing(payload)).execution.id, receipt.id);
  for (const change of [
    { durable: false }, { entityId: 'other' }, { paymentId: 'other' },
    { settlementId: 'other' }, { amount: 43 }, { currency: 'EUR' },
    { executionReference: '' }, { processorStatus: 'settled' },
    { verificationStatus: 'verified' }, { liveExecution: true },
    { executionMode: 'live' }, { simulatedProcessing: true }, { externalStatus: 'settled' },
  ]) {
    fetch.mock.mockImplementation(async () => Response.json({ success: true, execution: { ...receipt, ...change } }));
    await assert.rejects(client.executeSettlementProcessing(payload), /receipt could not be verified/);
  }
  fetch.mock.mockImplementation(async () => Response.json({ success: true, execution: { id: 'fake', processorStatus: 'processing' } }));
  await assert.rejects(client.executeSettlementProcessing(payload));
});

const payment = { id: 'payment-1', entityId: 'entity-1', linkedSettlementId: 'settlement-1', direction: 'outgoing', counterpartyType: 'vendor', method: 'digital_asset', status: 'initiated', releaseStatus: 'queued', approvalStatus: 'approved', complianceConfirmationStatus: 'confirmed', linkedWalletId: 'wallet-1', counterpartyId: 'vendor-1', linkedOnChainTransactionId: 'chain-1' };
const settlement = { id: 'settlement-1', entityId: 'entity-1', processorStatus: 'queued' };

test('release gate blocks bank/check dispatch even after local approval and denies invalid wallet release', () => {
  for (const method of ['ach', 'wire', 'check']) {
    assert.match(gate.getOutgoingReleaseBlockReason({ ...payment, method }, settlement), /durable provider approval adapter/);
  }
  for (const change of [{ approvalStatus: 'pending' }, { releaseStatus: 'released' }, { status: 'settled' }, { complianceConfirmationStatus: 'pending' }]) {
    assert.ok(gate.getOutgoingReleaseBlockReason({ ...payment, ...change }, settlement));
  }
  assert.ok(gate.getOutgoingReleaseBlockReason(payment, { ...settlement, entityId: 'other' }));
  assert.ok(gate.getOutgoingReleaseBlockReason(payment, { ...settlement, processorStatus: 'blocked' }));
  assert.equal(gate.getOutgoingReleaseBlockReason(payment, settlement), undefined);
});

const hash = '0x' + 'a'.repeat(64);
const blockHash = '0x' + 'b'.repeat(64);
test('wallet polling refuses fake hashes, mismatched/malformed receipts and unavailable providers', async () => {
  walletWindow.ethereum = { request: async () => { throw Error('unavailable'); } };
  assert.equal((await wallet.pollInjectedWalletTransaction('fake')).status, 'provider_unavailable');
  assert.equal((await wallet.pollInjectedWalletTransaction(hash)).status, 'provider_unavailable');
  for (const [value, expected] of [
    [null, 'pending'], [{ status: '0x1' }, 'provider_unavailable'],
    [{ transactionHash: blockHash, blockHash, status: '0x1' }, 'provider_unavailable'],
    [{ transactionHash: hash, blockHash, status: 'nonsense' }, 'provider_unavailable'],
    [{ transactionHash: hash, blockHash, status: '0x0' }, 'failed'],
    [{ transactionHash: hash, blockHash, status: '0x1' }, 'confirmed'],
  ]) {
    walletWindow.ethereum.request = async () => value;
    assert.equal((await wallet.pollInjectedWalletTransaction(hash)).status, expected);
  }
});

// Execute the actual component handlers with synthetic state and mocked
// external boundaries. No browser, payment provider or money is involved.
const page = ts.createSourceFile('AccountingPage.tsx', readFileSync(new URL('../src/components/pages/AccountingPage.tsx', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
function handler(name, bindings) {
  let found;
  function visit(node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(page) === name) found = node.initializer;
    ts.forEachChild(node, visit);
  }
  visit(page);
  assert.ok(found);
  const code = ts.transpileModule('const handler = ' + found.getText(page) + ';', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(...Object.keys(bindings), code + '\nreturn handler;')(...Object.values(bindings));
}

test('actual release handler never mutates bank records or broadcasts unapproved or failed wallet payments', async () => {
  for (const change of [{ method: 'ach' }, { method: 'wire' }, { method: 'check' }, { approvalStatus: 'pending' }, {}]) {
    let broadcasts = 0;
    let writes = 0;
    const run = handler('handleReleaseOutgoingPayment', {
      data: { payments: [{ ...payment, ...change }], settlements: [settlement], workspaceSettings: {},
        wallets: [{ id: 'wallet-1', entityId: 'entity-1' }], vendors: [{ id: 'vendor-1', entityId: 'entity-1' }],
        onChainTransactions: [{ id: 'chain-1', entityId: 'entity-1', linkedPaymentId: payment.id, linkedSettlementId: settlement.id, status: 'pending', txHash: '' }] },
      defaultEntity: undefined, setOperationsNotice: () => {}, setData: () => { writes++; },
      getOutgoingReleaseBlockReason: gate.getOutgoingReleaseBlockReason,
      isWalletTransactionHash: gate.isWalletTransactionHash,
      walletReleaseInFlight: { current: new Set() }, getRemittanceRailControl: () => null,
      hasHardRailBlocks: () => false, canUseInjectedWalletExecution: () => true,
      executeInjectedWalletPayment: async () => { broadcasts++; throw Error('wallet declined'); },
    });
    await run(payment.id);
    assert.equal(writes, 0);
    assert.equal(broadcasts, Object.keys(change).length ? 0 : 1);
  }
});

test('actual wallet confirmation handler does not write on missing or unavailable receipt', async () => {
  for (const txHash of ['', hash]) {
    let writes = 0;
    const run = handler('handleConfirmWalletSettlement', {
      data: { payments: [{ ...payment, releaseStatus: 'released' }], workspaceSettings: {},
        wallets: [{ id: 'wallet-1' }], onChainTransactions: [{ id: 'chain-1', status: 'pending', txHash }] },
      defaultEntity: undefined, setOperationsNotice: () => {}, setData: () => { writes++; },
      isWalletTransactionHash: gate.isWalletTransactionHash,
      pollInjectedWalletTransaction: async () => ({ status: 'provider_unavailable' }),
    });
    await run(payment.id);
    assert.equal(writes, 0);
  }
});

test('successful mock wallet broadcast retains reserve and only confirmed receipt finalizes once', async () => {
  let state = {
    payments: [{ ...payment, amount: 42, treasuryAccountId: 'treasury-1', settlementExecution: { processorStatus: 'queued' } }],
    settlements: [{ ...settlement, linkedTokenIds: ['token-1'], linkedRemittanceStatementId: 'remit-1' }],
    workspaceSettings: {}, wallets: [{ id: 'wallet-1', entityId: 'entity-1' }],
    vendors: [{ id: 'vendor-1', entityId: 'entity-1' }],
    onChainTransactions: [{ id: 'chain-1', entityId: 'entity-1', linkedPaymentId: payment.id, linkedSettlementId: settlement.id, status: 'pending', txHash: '' }],
    treasuryAccounts: [{ id: 'treasury-1', reservedBalance: 84 }],
    tokens: [{ id: 'token-1', status: 'issued' }], remittanceStatements: [{ id: 'remit-1', status: 'issued' }],
    instrumentSettlements: [], movementIdentifiers: [], taxReportingLinks: [], reconciliations: [],
  };
  const bindings = {
    data: state, defaultEntity: undefined, setOperationsNotice: () => {}, setData: f => { state = f(state); },
    getOutgoingReleaseBlockReason: gate.getOutgoingReleaseBlockReason, isWalletTransactionHash: gate.isWalletTransactionHash,
    walletReleaseInFlight: { current: new Set() }, getRemittanceRailControl: () => null,
    hasHardRailBlocks: () => false, canUseInjectedWalletExecution: () => true,
    executeInjectedWalletPayment: async () => ({ txHash: hash, transferKind: 'native_transfer' }),
    applyOperationalReconciliationStatus: () => ({ reconciliations: [] }),
  };
  await handler('handleReleaseOutgoingPayment', bindings)(payment.id);
  assert.equal(state.payments[0].status, 'initiated');
  assert.equal(state.settlements[0].status, 'clearing');
  assert.equal(state.settlements[0].verificationStatus, 'pending');
  assert.equal(state.onChainTransactions[0].txHash, hash);
  assert.equal(state.treasuryAccounts[0].reservedBalance, 84);
  assert.equal(state.tokens[0].status, 'issued');
  assert.equal(state.remittanceStatements[0].status, 'accepted');

  const confirm = handler('handleConfirmWalletSettlement', {
    ...bindings, data: state, pollInjectedWalletTransaction: async () => ({ status: 'confirmed' }),
  });
  // Two stale confirmations racing against the same original view must not release twice.
  await Promise.all([confirm(payment.id), confirm(payment.id)]);
  assert.equal(state.payments[0].status, 'settled');
  assert.equal(state.settlements[0].status, 'settled');
  assert.equal(state.treasuryAccounts[0].reservedBalance, 42);
  assert.equal(state.remittanceStatements[0].status, 'performed');
  assert.equal(state.tokens[0].status, 'verified');
});
