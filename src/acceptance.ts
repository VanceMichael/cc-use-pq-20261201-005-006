import assert from 'node:assert/strict';
import {randomBytes} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {once} from 'node:events';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import type {AddressInfo} from 'node:net';
import type {Server} from 'node:http';
import type {StaffRole} from './contracts.js';
import {JournalStore} from './state.js';
import {StaffAccounts, stationServer} from './http.js';

interface Verification {
  readonly name: string;
  readonly observed: string;
}

interface BasicResponse {
  readonly id?: string;
  readonly status?: string;
  readonly version?: number;
  readonly error?: string;
}

async function accept(): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'equipment-desk-'));
  const roles = ['intake', 'assessor', 'stock', 'dispatch', 'supervisor'] as const;
  const staff = roles.map(role => ({id: role, role, station: 'east', token: randomBytes(24).toString('hex')}));
  const checks: Verification[] = [];
  let now = '2026-10-05T08:00:00.000Z';
  const journal = join(directory, 'station.json');
  const accounts = new StaffAccounts(staff);
  let store = new JournalStore(journal);
  let server: Server | undefined;
  let base = '';
  let requestId = 0;
  async function listen(): Promise<Server> {
    const next = stationServer(store, accounts, () => now);
    next.listen(0, '127.0.0.1');
    await once(next, 'listening');
    const address = next.address() as AddressInfo;
    base = 'http://127.0.0.1:' + address.port;
    return next;
  }
  async function close(): Promise<void> {
    if (server) {
      server.close();
      server.closeIdleConnections();
      await once(server, 'close');
      server = undefined;
    }
    store.close();
  }
  function credentials(role: StaffRole) {
    const account = staff.find(value => value.role === role);
    assert(account);
    return {Authorization: 'Bearer ' + account.token};
  }
  async function command(
    role: StaffRole,
    name: string,
    data: Record<string, unknown>,
    expectedStatus = 200,
  ): Promise<BasicResponse> {
    const response = await fetch(base + '/commands/' + name, {
      method: 'POST',
      headers: {...credentials(role), 'Content-Type': 'application/json'},
      body: JSON.stringify({requestId: 'receipt-' + ++requestId, ...data}),
    });
    const value = await response.json() as BasicResponse;
    assert.equal(response.status, expectedStatus, JSON.stringify(value));
    return value;
  }
  async function get<T>(role: StaffRole, path: string): Promise<T> {
    const response = await fetch(base + path, {headers: credentials(role)});
    assert.equal(response.status, 200, path);
    return await response.json() as T;
  }
  try {
    server = await listen();
    await command('stock', 'registerAsset', {
      id: 'chair-19', serial: 'sample-19', kind: 'wheelchair', widthMm: 520,
      loadKg: 200, features: ['foldable'],
    });
    assert.equal((await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 1, passed: true, note: 'Brakes and latches checked',
    })).status, 'available');
    await command('assessor', 'addSlot', {
      id: 'slot-11', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-05T09:00:00.000Z', endsAt: '2026-10-05T09:30:00.000Z',
    });
    const opened = {
      requestId: 'first-open', id: 'sample-case',
      applicant: {reference: 'local-22', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-05T12:00:00.000Z',
    };
    const receipt = await command('intake', 'openCase', opened);
    await command('assessor', 'assess', {
      caseId: 'sample-case', caseVersion: 1, evidence: 'Measured fit at the desk',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    const plans = await get<{candidates: {assetId: string; slotId: string}[]}>('intake', '/cases/sample-case/plans');
    assert.deepEqual(plans.candidates.map(({assetId, slotId}) => [assetId, slotId]), [['chair-19', 'slot-11']]);
    await command('intake', 'reserve', {
      caseId: 'sample-case', caseVersion: 2, assetId: 'chair-19', assetVersion: 2,
      slotId: 'slot-11', slotVersion: 1,
    });
    const stock = await get<{items: {status: string; caseId: string}[]}>('stock', '/stock');
    assert.equal(stock.items[0]?.status, 'held');
    assert.equal(stock.items[0]?.caseId, 'sample-case');
    checks.push({name: 'allocation', observed: 'Matching assessment, cleared stock and an eligible slot were reserved together'});
    now = '2026-10-05T09:04:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'sample-case', caseVersion: 3, satisfactory: true, evidence: 'Fitting accepted',
    });
    assert.equal((await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-typo',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    }, 409)).error, 'handover_mismatch');
    await command('dispatch', 'handover', {
      caseId: 'sample-case', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-41',
    });
    now = '2026-10-06T09:03:00.000Z';
    await command('supervisor', 'withdrawAsset', {
      assetId: 'chair-19', assetVersion: 4, notice: 'notice-gear', reason: 'Check attachment straps',
    });
    await command('dispatch', 'acceptReturn', {
      caseId: 'sample-case', caseVersion: 5, serial: 'sample-19', receipt: 'return-41', condition: 'unknown',
    });
    await command('stock', 'clearReturn', {
      caseId: 'sample-case', caseVersion: 6, passed: true, note: 'Loan returned to station',
    });
    const returns = await get<{items: {status: string}[]}>('stock', '/stock');
    assert.equal(returns.items[0]?.status, 'maintenance');
    checks.push({name: 'return', observed: 'Returned stock stayed out of circulation while a withdrawal notice was open'});

    // Succession pledge and renewal for a fresh loan.
    await command('supervisor', 'clearWithdrawal', {
      assetId: 'chair-19', assetVersion: 7, notice: 'notice-gear', reason: 'Straps cleared',
    });
    await command('stock', 'inspect', {
      assetId: 'chair-19', assetVersion: 8, passed: true, note: 'Back in service',
    });
    await command('assessor', 'addSlot', {
      id: 'slot-21', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-07T09:00:00.000Z', endsAt: '2026-10-07T09:30:00.000Z',
    });
    await command('intake', 'openCase', {
      id: 'first-loan',
      applicant: {reference: 'person-loan', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'urgent', targetAt: '2026-10-30T00:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'first-loan', caseVersion: 1, evidence: 'Measured',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    await command('intake', 'reserve', {
      caseId: 'first-loan', caseVersion: 2, assetId: 'chair-19', assetVersion: 9,
      slotId: 'slot-21', slotVersion: 1,
    });
    now = '2026-10-07T09:05:00.000Z';
    await command('assessor', 'fit', {
      caseId: 'first-loan', caseVersion: 3, satisfactory: true, evidence: 'Accepted',
    });
    await command('dispatch', 'handover', {
      caseId: 'first-loan', caseVersion: 4, serial: 'sample-19',
      dueAt: '2026-10-20T00:00:00.000Z', receipt: 'delivery-77',
    });
    await command('intake', 'openCase', {
      id: 'next-household',
      applicant: {reference: 'person-next', contactChannel: 'station desk', district: 'east-village'},
      requestedKind: 'wheelchair', priority: 'routine', targetAt: '2026-10-30T00:00:00.000Z',
    });
    await command('assessor', 'assess', {
      caseId: 'next-household', caseVersion: 1, evidence: 'Measured',
      profile: {kind: 'wheelchair', minWidthMm: 480, maxWidthMm: 530, loadKg: 100, requiredFeatures: ['foldable']},
    });
    await command('assessor', 'addSlot', {
      id: 'slot-22', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-21T10:00:00.000Z', endsAt: '2026-10-21T10:30:00.000Z',
    });
    await command('intake', 'pledgeSuccession', {
      caseId: 'next-household', caseVersion: 2, borrowerCaseId: 'first-loan',
      assetId: 'chair-19', assetVersion: 11, slotId: 'slot-22', slotVersion: 1,
      promisedReturnAt: '2026-10-20T00:00:00.000Z', inspectionMinutes: 120,
    });
    const board = await get<{items: {confirmable: boolean; reason?: string}[]}>('intake', '/successions');
    assert.equal(board.items[0]?.confirmable, false);
    assert.equal(board.items[0]?.reason, 'asset-not-returned');
    await command('dispatch', 'requestRenewal', {
      caseId: 'first-loan', caseVersion: 5,
      requestedDueAt: '2026-10-25T00:00:00.000Z', reason: 'Family still needs it',
    });
    const conflict = await command('supervisor', 'decideRenewal', {
      caseId: 'first-loan', caseVersion: 6, approved: true, note: 'Would miss the pledge',
    }, 409);
    assert.equal(conflict.error, 'succession_conflict');
    await command('stock', 'registerAsset', {
      id: 'chair-20', serial: 'sample-20', kind: 'wheelchair', widthMm: 500,
      loadKg: 180, features: ['foldable'],
    });
    await command('stock', 'inspect', {
      assetId: 'chair-20', assetVersion: 1, passed: true, note: 'Ready',
    });
    await command('assessor', 'addSlot', {
      id: 'slot-23', specialist: 'assessor', kinds: ['wheelchair'],
      startsAt: '2026-10-26T09:00:00.000Z', endsAt: '2026-10-26T09:30:00.000Z',
    });
    await command('intake', 'arrangeAlternative', {
      caseId: 'next-household', caseVersion: 3,
      alternativeAssetId: 'chair-20', alternativeAssetVersion: 2,
      alternativeSlotId: 'slot-23', alternativeSlotVersion: 1,
      reason: 'Keep the household promise with another chair',
    });
    await command('supervisor', 'decideRenewal', {
      caseId: 'first-loan', caseVersion: 6, approved: true, note: 'Alternative secured',
    });
    const loanDetail = await get<{handover: {dueAt: string; agreedDueAt?: string}}>(
      'dispatch', '/cases/first-loan');
    assert.equal(loanDetail.handover.dueAt, '2026-10-20T00:00:00.000Z');
    assert.equal(loanDetail.handover.agreedDueAt, '2026-10-25T00:00:00.000Z');
    now = '2026-10-25T00:00:00.000Z';
    await command('dispatch', 'acceptReturn', {
      caseId: 'first-loan', caseVersion: 7, serial: 'sample-19',
      receipt: 'return-77', condition: 'clear',
    });
    await command('stock', 'clearReturn', {
      caseId: 'first-loan', caseVersion: 8, passed: true, note: 'Intact',
    });
    const ready = await get<{items: {confirmable: boolean; reason?: string}[]}>(
      'intake', '/successions');
    assert.equal(ready.items[0]?.confirmable, true);
    await command('intake', 'confirmSuccession', {
      caseId: 'next-household', caseVersion: 4, note: 'Ready for fitting',
    });
    const nextCase = await get<{status: string}>('intake', '/cases/next-household');
    assert.equal(nextCase.status, 'reserved');
    checks.push({
      name: 'succession',
      observed: 'A conditional succession survived renewal conflict handling, an alternative and real return clearance before confirmation',
    });

    await close();
    store = new JournalStore(journal);
    server = await listen();
    assert.deepEqual(await command('intake', 'openCase', opened), receipt);
    const item = await get<{status: string}>('dispatch', '/cases/sample-case');
    assert.equal(item.status, 'closed');
    const history = await get<{items: {action: string}[]}>('supervisor', '/cases/sample-case/history');
    assert.equal(history.items.filter(row => row.action === 'case-opened').length, 1);
    checks.push({name: 'restart', observed: 'Closed case, recall and the original command receipt survived reopening'});
    process.stdout.write(JSON.stringify({checks}, null, 2) + '\n');
  } finally {
    await close();
    await rm(directory, {recursive: true, force: true});
  }
}

try {
  await accept();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
