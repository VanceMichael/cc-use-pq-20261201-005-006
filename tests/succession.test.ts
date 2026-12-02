import assert from 'node:assert/strict';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import type {TestContext} from 'node:test';
import {DeskError} from '../src/contracts.js';
import type {Actor, StaffRole} from '../src/contracts.js';
import {custodyDesk, receiptLookup} from '../src/custody.js';
import {caseDetail, stationInventory, workQueue} from '../src/planning.js';
import {exceptionDesk} from '../src/reporting.js';
import {execute} from '../src/station.js';
import {JournalStore} from '../src/state.js';
import {successionBoard} from '../src/succession.js';

const start = '2026-10-05T08:00:00.000Z';
const slotStart = '2026-10-05T09:00:00.000Z';
const slotEnd = '2026-10-05T09:30:00.000Z';
const returnAt = '2026-10-15T10:00:00.000Z';
const successionStart = '2026-10-15T12:00:00.000Z';
const successionEnd = '2026-10-15T12:30:00.000Z';
const alternativeStart = '2026-10-16T09:00:00.000Z';
const alternativeEnd = '2026-10-16T09:30:00.000Z';
const targetAt = '2026-10-20T12:00:00.000Z';
const dueAt = '2026-10-15T10:00:00.000Z';
const profile = {
  kind: 'walker',
  minWidthMm: 450,
  maxWidthMm: 520,
  requiredFeatures: ['brake'],
  loadKg: 100,
};

function actor(role: StaffRole, id = role): Actor {
  return {role, id, station: 'east'};
}

function fixture(t: TestContext) {
  const folder = mkdtempSync(join(tmpdir(), 'desk-succession-'));
  const path = join(folder, 'journal.json');
  const store = new JournalStore(path);
  let counter = 0;
  let at = start;
  t.after(() => {
    store.close();
    rmSync(folder, {recursive: true, force: true});
  });
  function command(role: StaffRole, action: string, input: Record<string, unknown>) {
    return execute(store, actor(role), at, action, {requestId: 'q' + ++counter, ...input});
  }
  function openCase(id: string) {
    return command('intake', 'openCase', {
      id,
      applicant: {reference: 'person-' + id, contactChannel: 'front desk', district: 'river'},
      requestedKind: 'walker',
      priority: 'urgent',
      targetAt,
    });
  }
  function assess(id: string, version: number) {
    return command('assessor', 'assess', {
      caseId: id, caseVersion: version, profile, evidence: 'Measurements entered by the team',
    });
  }
  function asset(id: string, widthMm = 500) {
    command('stock', 'registerAsset', {
      id, serial: 'serial-' + id, kind: 'walker', widthMm,
      loadKg: 190, features: ['brake'],
    });
    return command('stock', 'inspect', {
      assetId: id, assetVersion: 1, passed: true, note: 'Frame and brakes checked',
    });
  }
  function slot(id: string, startsAt: string, endsAt: string) {
    return command('supervisor', 'addSlot', {
      id, specialist: 'assessor', kinds: ['walker'], startsAt, endsAt,
    });
  }
  /** Lends asset-1 to case-a through reserve, fitting and handover. */
  function lendA() {
    openCase('case-a');
    assess('case-a', 1);
    asset('asset-1');
    slot('slot-a', slotStart, slotEnd);
    command('intake', 'reserve', {
      caseId: 'case-a', caseVersion: 2, assetId: 'asset-1', assetVersion: 2,
      slotId: 'slot-a', slotVersion: 1,
    });
    at = slotStart;
    command('assessor', 'fit', {
      caseId: 'case-a', caseVersion: 3, satisfactory: true, evidence: 'Adjusted and accepted',
    });
    return command('dispatch', 'handover', {
      caseId: 'case-a', caseVersion: 4, serial: 'serial-asset-1', receipt: 'delivery-a', dueAt,
    });
  }
  /** Assesses case-b, the next household waiting for asset-1. */
  function readyB() {
    openCase('case-b');
    assess('case-b', 1);
    slot('slot-b', successionStart, successionEnd);
  }
  const pledgeInput = {
    caseId: 'case-b',
    caseVersion: 2,
    borrowerCaseId: 'case-a',
    assetId: 'asset-1',
    assetVersion: 4,
    slotId: 'slot-b',
    slotVersion: 1,
    promisedReturnAt: returnAt,
    inspectionMinutes: 60,
  };
  return {
    view: () => store.read(),
    at: (value: string) => { at = value; },
    command, openCase, assess, asset, slot, lendA, readyB, pledgeInput,
  };
}

function rejects(command: () => unknown, code: string, status?: number): void {
  assert.throws(command, value => value instanceof DeskError &&
    value.code === code && (status === undefined || value.status === status));
}

test('a succession pledge holds a conditional appointment while the equipment stays on loan', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  const result = f.command('intake', 'pledgeSuccession', f.pledgeInput);
  assert.equal(result.status, 'assessed');
  const view = f.view();
  const nextCase = view.cases.get('case-b');
  assert.equal(nextCase?.succession?.status, 'pledged');
  assert.equal(nextCase?.succession?.expectedReadyAt, '2026-10-15T11:00:00.000Z');
  assert.equal(nextCase?.hold, undefined);
  assert.equal(view.slots.get('slot-b')?.status, 'pledged');
  assert.equal(view.slots.get('slot-b')?.caseId, 'case-b');
  assert.equal(view.assets.get('asset-1')?.status, 'on-loan');
  assert.equal(view.assets.get('asset-1')?.caseId, 'case-a');
  assert.equal(stationInventory(view, actor('stock')).find(row => row.id === 'asset-1')?.pledgedTo, 'case-b');
});

test('the appointment must leave the promised return plus required inspection time', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  rejects(() => f.command('intake', 'pledgeSuccession', {
    ...f.pledgeInput, inspectionMinutes: 180,
  }), 'inspection_window', 422);
  rejects(() => f.command('intake', 'pledgeSuccession', {
    ...f.pledgeInput, assetId: 'asset-x',
  }), 'not_found', 404);
  rejects(() => f.command('stock', 'pledgeSuccession', f.pledgeInput), 'forbidden', 403);
  f.slot('tight', '2026-10-15T10:30:00.000Z', '2026-10-15T11:00:00.000Z');
  rejects(() => f.command('intake', 'pledgeSuccession', {
    ...f.pledgeInput, slotId: 'tight', slotVersion: 1,
  }), 'inspection_window', 422);
  assert.equal(f.view().slots.get('tight')?.status, 'available');
});

test('the board shows whether scheduling can confirm the handover at each stage', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at('2026-10-10T08:00:00.000Z');
  let board = successionBoard(f.view(), actor('intake'), '2026-10-10T08:00:00.000Z');
  assert.equal(board.items.length, 1);
  assert.equal(board.items[0]?.confirmable, false);
  assert.equal(board.items[0]?.reason, 'asset-not-returned');
  assert.equal(board.readyToConfirm, 0);
  assert.equal(board.blocked, 1);
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 5, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'clear',
  });
  board = successionBoard(f.view(), actor('stock'), returnAt);
  assert.equal(board.items[0]?.confirmable, false);
  assert.equal(board.items[0]?.reason, 'inspection-pending');
  assert.equal(board.items[0]?.borrowerStatus, 'returning');
  rejects(() => f.command('intake', 'confirmSuccession', {
    caseId: 'case-b', caseVersion: 3,
  }), 'succession_not_ready');
});

test('a failed inspection keeps the promise and blocks confirmation until an alternative or cancellation', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 5, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'damaged',
  });
  f.command('stock', 'clearReturn', {
    caseId: 'case-a', caseVersion: 6, passed: false, note: 'Brake worn out',
  });
  const board = successionBoard(f.view(), actor('intake'), '2026-10-15T11:30:00.000Z');
  assert.equal(board.items[0]?.confirmable, false);
  assert.equal(board.items[0]?.reason, 'inspection-failed');
  rejects(() => f.command('intake', 'confirmSuccession', {
    caseId: 'case-b', caseVersion: 3,
  }), 'succession_not_ready');
  assert.equal(f.view().cases.get('case-b')?.succession?.status, 'pledged');
  f.command('intake', 'cancelSuccession', {
    caseId: 'case-b', caseVersion: 3, reason: 'Family chose another model',
  });
  const view = f.view();
  assert.equal(view.cases.get('case-b')?.succession?.status, 'cancelled');
  assert.equal(view.slots.get('slot-b')?.status, 'available');
  assert.equal(view.slots.get('slot-b')?.caseId, undefined);
});

test('after return and passing clearance the succession confirms into an ordinary reservation', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 5, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'clear',
  });
  f.command('stock', 'clearReturn', {
    caseId: 'case-a', caseVersion: 6, passed: true, note: 'Received intact',
  });
  const board = successionBoard(f.view(), actor('dispatch'), '2026-10-15T11:30:00.000Z');
  assert.equal(board.items[0]?.confirmable, true);
  assert.equal(board.items[0]?.assetAvailableSince, returnAt);
  const confirmed = f.command('intake', 'confirmSuccession', {
    caseId: 'case-b', caseVersion: 3, note: 'Handover window confirmed',
  });
  assert.equal(confirmed.status, 'reserved');
  const view = f.view();
  assert.equal(view.cases.get('case-b')?.status, 'reserved');
  assert.equal(view.cases.get('case-b')?.hold?.assetId, 'asset-1');
  assert.equal(view.cases.get('case-b')?.succession?.status, 'confirmed');
  assert.equal(view.assets.get('asset-1')?.status, 'held');
  assert.equal(view.assets.get('asset-1')?.caseId, 'case-b');
  assert.equal(view.slots.get('slot-b')?.status, 'held');
  assert.equal(successionBoard(view, actor('intake'), '2026-10-15T11:30:00.000Z').items.length, 0);
});

test('a pending renewal keeps the original due date for reminders until a decision is recorded', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at('2026-10-12T09:00:00.000Z');
  const requestedDueAt = '2026-10-22T10:00:00.000Z';
  f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5, requestedDueAt, reason: 'Family still needs the walker',
  });
  const pending = f.view().cases.get('case-a');
  assert.equal(pending?.renewal?.status, 'pending');
  assert.equal(pending?.handover?.agreedDueAt, undefined);
  const desk = custodyDesk(f.view(), actor('dispatch'), '2026-10-16T09:00:00.000Z');
  const row = desk.items.find(item => item.caseId === 'case-a');
  assert.equal(row?.dueAt, dueAt);
  assert.equal(row?.originalDueAt, dueAt);
  assert.equal(row?.renewalStatus, 'pending');
  assert.equal(row?.status, 'overdue');
  assert.deepEqual(row?.impactedSuccessions.map(item => item.caseId), ['case-b']);
  const exceptions = exceptionDesk(f.view(), actor('dispatch'), '2026-10-16T09:00:00.000Z');
  assert.equal(exceptions.lateLoans[0]?.id, 'case-a');
  assert.equal(exceptions.lateLoans[0]?.dueAt, dueAt);
  const card = workQueue(f.view(), actor('dispatch'), '2026-10-16T09:00:00.000Z')
    .find(item => item.id === 'case-a');
  assert.equal(card?.nextAction, 'review-renewal');
});

test('a renewal that breaks the succession inspection window cannot silently move it', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at('2026-10-12T09:00:00.000Z');
  f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: '2026-10-22T10:00:00.000Z', reason: 'Need more time',
  });
  rejects(() => f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 6, approved: true, note: 'Approve directly',
  }), 'succession_conflict');
  const untouched = f.view().cases.get('case-b');
  assert.equal(untouched?.succession?.promisedReturnAt, returnAt);
  assert.equal(f.view().cases.get('case-a')?.renewal?.status, 'pending');
  f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 6, approved: false, note: 'Wait for the next household',
  });
  const rejected = f.view().cases.get('case-a');
  assert.equal(rejected?.renewal?.status, 'rejected');
  assert.equal(rejected?.handover?.agreedDueAt, undefined);
  const detail = caseDetail(f.view(), actor('dispatch'), 'case-a', '2026-10-12T09:00:00.000Z');
  assert.deepEqual(detail.impactedSuccessions.map(item => item.caseId), ['case-b']);
});

test('an alternative arrangement can be confirmed before the renewal is approved', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.asset('asset-2', 510);
  f.slot('slot-c', alternativeStart, alternativeEnd);
  f.at('2026-10-12T09:00:00.000Z');
  f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: '2026-10-22T10:00:00.000Z', reason: 'Need more time',
  });
  f.command('intake', 'arrangeAlternative', {
    caseId: 'case-b', caseVersion: 3,
    alternativeAssetId: 'asset-2', alternativeAssetVersion: 2,
    alternativeSlotId: 'slot-c', alternativeSlotVersion: 1,
    reason: 'Keep the promised fitting with compatible equipment',
  });
  const view = f.view();
  const moved = view.cases.get('case-b');
  assert.equal(moved?.succession?.assetId, 'asset-2');
  assert.equal(moved?.succession?.slotId, 'slot-c');
  assert.equal(view.slots.get('slot-b')?.status, 'available');
  assert.equal(view.slots.get('slot-c')?.status, 'pledged');
  assert.equal(view.assets.get('asset-2')?.status, 'available');
  f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 6, approved: true, note: 'Alternative secured',
  });
  const after = f.view();
  assert.equal(after.cases.get('case-a')?.handover?.agreedDueAt, '2026-10-22T10:00:00.000Z');
  assert.equal(after.cases.get('case-a')?.handover?.dueAt, dueAt);
  // The alternative pledge depends on asset-2, so it keeps its original readiness promise.
  assert.equal(after.cases.get('case-b')?.succession?.assetId, 'asset-2');
  assert.equal(after.cases.get('case-b')?.succession?.promisedReturnAt, returnAt);
  const loan = custodyDesk(after, actor('dispatch'), '2026-10-16T09:00:00.000Z')
    .items.find(item => item.caseId === 'case-a');
  assert.equal(loan?.dueAt, '2026-10-22T10:00:00.000Z');
  assert.equal(loan?.originalDueAt, dueAt);
  assert.equal(loan?.agreedDueAt, '2026-10-22T10:00:00.000Z');
});

test('an approved renewal that still fits the appointment updates the promise and receipt dates', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at('2026-10-12T09:00:00.000Z');
  f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: '2026-10-15T10:30:00.000Z', reason: 'Short extension',
  });
  f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 6, approved: true, note: 'Inspection still finishes on time',
  });
  const view = f.view();
  assert.equal(view.cases.get('case-a')?.renewal?.status, 'approved');
  assert.equal(view.cases.get('case-b')?.succession?.expectedReadyAt, '2026-10-15T11:30:00.000Z');
  const receipt = receiptLookup(view, actor('dispatch'), 'delivery-a') as {
    kind: string;
    receipt: {dueAt: string; agreedDueAt?: string};
  };
  assert.equal(receipt.kind, 'handover');
  assert.equal(receipt.receipt.dueAt, dueAt);
  assert.equal(receipt.receipt.agreedDueAt, '2026-10-15T10:30:00.000Z');
});

test('an early return voids the pending renewal and re-judges the succession from the real return', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at('2026-10-10T09:00:00.000Z');
  f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: '2026-10-22T10:00:00.000Z', reason: 'Need more time',
  });
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 6, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'clear',
  });
  const returned = f.view().cases.get('case-a');
  assert.equal(returned?.renewal?.status, 'void');
  rejects(() => f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 7, approved: true, note: 'Late decision',
  }), 'renewal_state');
  f.command('stock', 'clearReturn', {
    caseId: 'case-a', caseVersion: 7, passed: true, note: 'Received intact',
  });
  const board = successionBoard(f.view(), actor('intake'), '2026-10-15T11:30:00.000Z');
  assert.equal(board.items[0]?.confirmable, true);
  f.command('intake', 'confirmSuccession', {caseId: 'case-b', caseVersion: 3});
  assert.equal(f.view().cases.get('case-b')?.status, 'reserved');
});

test('a pledge that misses the appointment cannot be confirmed and must be cancelled or replaced', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 5, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'clear',
  });
  f.command('stock', 'clearReturn', {
    caseId: 'case-a', caseVersion: 6, passed: true, note: 'Cleared late',
  });
  // The remaining inspection time is extended and the equipment only opens
  // after the pledged appointment has already passed.
  const asset = f.view().assets.get('asset-1');
  assert.ok(asset);
  f.at('2026-10-15T11:45:00.000Z');
  f.command('stock', 'sendToInspection', {
    assetId: 'asset-1', assetVersion: asset.version, reason: 'Second check required',
  });
  f.at('2026-10-15T13:30:00.000Z');
  f.command('stock', 'inspect', {
    assetId: 'asset-1', assetVersion: asset.version + 1, passed: true, note: 'Finally cleared',
  });
  const board = successionBoard(f.view(), actor('intake'), '2026-10-16T08:00:00.000Z');
  assert.equal(board.items[0]?.confirmable, false);
  assert.equal(board.items[0]?.reason, 'appointment-passed');
  rejects(() => f.command('intake', 'confirmSuccession', {
    caseId: 'case-b', caseVersion: 3,
  }), 'succession_not_ready');
});

test('ordinary case changes are blocked while an active succession exists', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  const nextCase = f.view().cases.get('case-b');
  const caseVersion = nextCase?.version ?? 0;
  const assetVersion = f.view().assets.get('asset-1')?.version ?? 0;
  rejects(() => f.command('assessor', 'assess', {
    caseId: 'case-b', caseVersion, profile, evidence: 'New measurements',
  }), 'succession_open');
  rejects(() => f.command('intake', 'reserve', {
    caseId: 'case-b', caseVersion, assetId: 'asset-1', assetVersion,
    slotId: 'slot-b', slotVersion: 2,
  }), 'succession_open');
  rejects(() => f.command('intake', 'correctCase', {
    caseId: 'case-b', caseVersion, targetAt, priority: 'urgent',
    contactChannel: 'community desk', reason: 'Contact change',
  }), 'succession_open');
  rejects(() => f.command('supervisor', 'withdrawAsset', {
    assetId: 'asset-1', assetVersion, notice: 'NB-9', reason: 'Recall',
  }), 'succession_open');
});

test('an alternative cannot reuse the pledged equipment or an appointment already promised', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.asset('asset-2', 510);
  f.slot('slot-c', alternativeStart, alternativeEnd);
  rejects(() => f.command('intake', 'arrangeAlternative', {
    caseId: 'case-b', caseVersion: 3,
    alternativeAssetId: 'asset-1', alternativeAssetVersion: 4,
    alternativeSlotId: 'slot-b', alternativeSlotVersion: 2,
    reason: 'No real change',
  }), 'unchanged_succession', 422);
  rejects(() => f.command('intake', 'arrangeAlternative', {
    caseId: 'case-b', caseVersion: 3,
    alternativeAssetId: 'asset-2', alternativeAssetVersion: 2,
    alternativeSlotId: 'slot-b', alternativeSlotVersion: 2,
    reason: 'Reuse the promised appointment',
  }), 'slot_state');
});

test('the stock inventory and board expose when the equipment actually opens', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  const onLoan = stationInventory(f.view(), actor('stock'));
  const row = onLoan.find(item => item.id === 'asset-1');
  assert.equal(row?.status, 'on-loan');
  assert.equal(row?.pledgedTo, 'case-b');
  f.at(returnAt);
  f.command('dispatch', 'acceptReturn', {
    caseId: 'case-a', caseVersion: 5, serial: 'serial-asset-1',
    receipt: 'return-a', condition: 'clear',
  });
  f.command('stock', 'clearReturn', {
    caseId: 'case-a', caseVersion: 6, passed: true, note: 'Cleared',
  });
  const cleared = stationInventory(f.view(), actor('stock')).find(item => item.id === 'asset-1');
  assert.equal(cleared?.status, 'available');
  assert.equal(cleared?.availableSince, returnAt);
  const board = successionBoard(f.view(), actor('stock'), '2026-10-15T11:30:00.000Z');
  assert.equal(board.items[0]?.assetAvailableSince, returnAt);
});

test('renewal decisions require a pending request and an eligible borrowing case', t => {
  const f = fixture(t);
  f.lendA();
  rejects(() => f.command('dispatch', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: dueAt, reason: 'Same date is not a renewal',
  }), 'invalid_time', 422);
  rejects(() => f.command('supervisor', 'decideRenewal', {
    caseId: 'case-a', caseVersion: 5, approved: true, note: 'Nothing to review',
  }), 'renewal_state');
  rejects(() => f.command('intake', 'requestRenewal', {
    caseId: 'case-a', caseVersion: 5,
    requestedDueAt: '2026-10-22T10:00:00.000Z', reason: 'Wrong role',
  }), 'forbidden', 403);
});

test('a cancelled succession releases the appointment and lets the case be reallocated normally', t => {
  const f = fixture(t);
  f.lendA();
  f.readyB();
  f.command('intake', 'pledgeSuccession', f.pledgeInput);
  f.command('intake', 'cancelSuccession', {
    caseId: 'case-b', caseVersion: 3, reason: 'Applicant moved away',
  });
  const view = f.view();
  assert.equal(view.cases.get('case-b')?.succession?.status, 'cancelled');
  assert.equal(view.slots.get('slot-b')?.status, 'available');
  // After cancellation ordinary planning works again.
  f.asset('asset-2', 490);
  f.command('intake', 'reserve', {
    caseId: 'case-b', caseVersion: 4, assetId: 'asset-2', assetVersion: 2,
    slotId: 'slot-b', slotVersion: 3,
  });
  assert.equal(f.view().cases.get('case-b')?.status, 'reserved');
});
