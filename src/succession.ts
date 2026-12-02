import type {
  Actor, Asset, CaseRecord, Change, CommandContext, EventMeta, JsonObject, Slot, SuccessionPledge,
} from './contracts.js';
import {
  activePledge, addMinutes, assertFuture, assertRole, assertVersion, boolean, effectiveDueAt,
  fail, instant, integer, key, present, text,
} from './contracts.js';
import {assetAt, caseAt, slotAt} from './state.js';
import type {Pending, View} from './state.js';
import {mismatch} from './station.js';

const maxVersion = Number.MAX_SAFE_INTEGER;

function result(
  cx: CommandContext,
  action: string,
  item: {id: string; version: number; status: string},
  metadata: EventMeta,
  changes: Change[],
  audits: {action: string; metadata: EventMeta}[] = [],
): Pending {
  return {
    result: {id: item.id, version: item.version, status: item.status},
    changes,
    audits: [
      {action, actor: cx.actor.id, at: cx.now, station: cx.actor.station, metadata},
      ...audits.map(entry => ({
        action: entry.action, actor: cx.actor.id, at: cx.now, station: cx.actor.station, metadata: entry.metadata,
      })),
    ],
  };
}

function currentCase(view: View, cx: CommandContext, row: JsonObject): CaseRecord {
  const item = caseAt(view, key(row, 'caseId'), cx.actor);
  assertVersion(item, integer(row, 'caseVersion', 1, maxVersion));
  return item;
}

function currentAsset(view: View, cx: CommandContext, row: JsonObject, field = 'assetId'): Asset {
  const item = assetAt(view, key(row, field), cx.actor);
  assertVersion(item, integer(row, field === 'assetId' ? 'assetVersion' : 'alternativeAssetVersion', 1, maxVersion));
  return item;
}

function currentSlot(view: View, cx: CommandContext, row: JsonObject, field = 'slotId'): Slot {
  const item = slotAt(view, key(row, field), cx.actor);
  assertVersion(item, integer(row, field === 'slotId' ? 'slotVersion' : 'alternativeSlotVersion', 1, maxVersion));
  return item;
}

function optionalNote(row: JsonObject): string | undefined {
  return row.note === undefined ? undefined : text(row, 'note', 500);
}

function slotWindow(slot: Slot, now: string): string {
  const length = (Date.parse(slot.endsAt) - Date.parse(slot.startsAt)) / 60_000;
  return addMinutes(slot.startsAt, Math.min(15, length));
}

function otherPledgeUsesAsset(view: View, station: string, assetId: string, exceptCase?: string): boolean {
  for (const item of view.cases.values()) {
    const pledge = activePledge(item);
    if (pledge && item.station === station && pledge.assetId === assetId && item.id !== exceptCase) {
      return true;
    }
  }
  return false;
}

function assertSlotFits(
  slot: Slot,
  item: CaseRecord,
  assessment: NonNullable<CaseRecord['assessment']>,
  readyAt: string,
  now: string,
): void {
  assertFuture(slot.startsAt, now, 'Appointment start');
  if (!slot.kinds.includes(assessment.kind)) {
    fail('appointment_mismatch', 'Appointment is not for this equipment kind', 422);
  }
  if (slot.endsAt > item.targetAt) {
    fail('appointment_too_late', 'Appointment ends after the case target date', 422);
  }
  if (slot.startsAt < readyAt) {
    fail('inspection_window', 'The appointment must leave the required inspection time after return', 422);
  }
}

/**
 * Registers a conditional succession fitting: the next household keeps an
 * appointment while the equipment is still on loan, leaving enough inspection
 * time after the borrower's promised return.
 */
export function pledgeSuccession(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const item = currentCase(view, cx, row);
  if (item.status !== 'assessed' || !item.assessment) {
    return fail('case_state', 'A succession needs a current assessment and no allocation');
  }
  if (activePledge(item)) {
    return fail('succession_open', 'This case already has an active succession pledge');
  }
  const asset = currentAsset(view, cx, row);
  const slot = currentSlot(view, cx, row);
  const borrower = caseAt(view, key(row, 'borrowerCaseId'), cx.actor);
  if (borrower.status !== 'on-loan' || !borrower.hold || borrower.hold.assetId !== asset.id) {
    return fail('pledge_asset_not_on_loan', 'The chosen equipment is not currently held by that borrowing case', 422);
  }
  if (asset.status !== 'on-loan' || asset.caseId !== borrower.id) {
    return fail('asset_state', 'The equipment must remain on loan to the current household');
  }
  if (slot.status !== 'available' || slot.caseId) {
    return fail('slot_state', 'The appointment must be free before a succession can be pledged');
  }
  const assessment = present(item.assessment, 'Assessment');
  const issues = mismatch(asset, assessment);
  if (issues.length) {
    return fail('equipment_mismatch', issues.join(', '), 422);
  }
  const promisedReturnAt = instant(row, 'promisedReturnAt');
  assertFuture(promisedReturnAt, cx.now, 'Promised return');
  const inspectionMinutes = integer(row, 'inspectionMinutes', 1, 24 * 60);
  const expectedReadyAt = addMinutes(promisedReturnAt, inspectionMinutes);
  assertSlotFits(slot, item, assessment, expectedReadyAt, cx.now);
  const pledge: SuccessionPledge = {
    assetId: asset.id,
    slotId: slot.id,
    borrowerCaseId: borrower.id,
    assessmentRevision: assessment.revision,
    promisedReturnAt,
    inspectionMinutes,
    expectedReadyAt,
    madeAt: cx.now,
    status: 'pledged',
  };
  const revised: CaseRecord = {...item, version: item.version + 1, succession: pledge};
  const pledgedSlot: Slot = {...slot, version: slot.version + 1, status: 'pledged', caseId: item.id};
  return result(cx, 'succession-pledged', revised,
    {caseId: item.id, assetId: asset.id, slotId: slot.id},
    [{kind: 'case', value: revised}, {kind: 'slot', value: pledgedSlot}]);
}

export interface PledgeEvaluation {
  readonly confirmable: boolean;
  readonly reason?: string;
}

export function evaluatePledge(view: View, item: CaseRecord, at: string): PledgeEvaluation {
  const pledge = present(activePledge(item), 'Succession pledge');
  const slot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
  const asset = present(view.assets.get(pledge.assetId), 'Pledged asset');
  const borrower = view.cases.get(pledge.borrowerCaseId);
  if (slot.startsAt <= at) {
    return {confirmable: false, reason: 'appointment-passed'};
  }
  if (!item.assessment || item.assessment.revision !== pledge.assessmentRevision) {
    return {confirmable: false, reason: 'assessment-revised'};
  }
  if (borrower?.status === 'on-loan') {
    return {confirmable: false, reason: 'asset-not-returned'};
  }
  if (borrower?.status === 'returning') {
    return {confirmable: false, reason: 'inspection-pending'};
  }
  if (asset.withdrawal) {
    return {confirmable: false, reason: 'withdrawal-open'};
  }
  if (asset.status === 'maintenance') {
    return {confirmable: false, reason: 'inspection-failed'};
  }
  if (asset.status !== 'available' || asset.caseId) {
    return {confirmable: false, reason: 'asset-not-ready'};
  }
  if (asset.availableSince && asset.availableSince > slot.startsAt) {
    return {confirmable: false, reason: 'ready-after-appointment'};
  }
  return {confirmable: true};
}

/** Confirms the conditional succession once return and clearance are real. */
export function confirmSuccession(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const item = currentCase(view, cx, row);
  const pledge = activePledge(item);
  if (!pledge) {
    return fail('succession_state', 'This case has no active succession pledge');
  }
  const evaluation = evaluatePledge(view, item, cx.now);
  if (!evaluation.confirmable) {
    return fail('succession_not_ready', 'The succession cannot be confirmed yet: ' + evaluation.reason, 409);
  }
  const asset = present(view.assets.get(pledge.assetId), 'Pledged asset');
  const slot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
  const assessment = present(item.assessment, 'Assessment');
  const note = optionalNote(row);
  const confirmedPledge: SuccessionPledge = {
    ...pledge, status: 'confirmed', confirmedAt: cx.now, resolvedAt: cx.now, outcomeNote: note,
  };
  const revised: CaseRecord = {
    ...item,
    version: item.version + 1,
    status: 'reserved',
    hold: {
      assetId: asset.id,
      slotId: slot.id,
      assessmentRevision: assessment.revision,
      expiresAt: slotWindow(slot, cx.now),
      madeAt: cx.now,
    },
    succession: confirmedPledge,
  };
  return result(cx, 'succession-confirmed', revised,
    {caseId: item.id, assetId: asset.id, slotId: slot.id},
    [
      {kind: 'case', value: revised},
      {kind: 'asset', value: {...asset, version: asset.version + 1, status: 'held', caseId: item.id}},
      {kind: 'slot', value: {...slot, version: slot.version + 1, status: 'held', caseId: item.id}},
    ]);
}

export function cancelSuccession(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake', 'supervisor');
  const item = currentCase(view, cx, row);
  const pledge = activePledge(item);
  if (!pledge) {
    return fail('succession_state', 'This case has no active succession pledge');
  }
  const reason = text(row, 'reason', 500);
  const slot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
  const resolvedPledge: SuccessionPledge = {
    ...pledge, status: 'cancelled', resolvedAt: cx.now, outcomeNote: reason,
  };
  const revised: CaseRecord = {...item, version: item.version + 1, succession: resolvedPledge};
  const freedSlot: Slot = {
    ...slot, version: slot.version + 1,
    status: cx.now >= slot.startsAt ? 'cancelled' : 'available',
    caseId: undefined,
  };
  return result(cx, 'succession-cancelled', revised,
    {caseId: item.id, assetId: pledge.assetId, slotId: slot.id, reason},
    [{kind: 'case', value: revised}, {kind: 'slot', value: freedSlot}]);
}

/**
 * Moves the succession to a compatible alternative asset and appointment. The
 * original succession promise is retained; the alternative is confirmed here
 * before the renewal decision is taken.
 */
export function arrangeAlternative(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'intake');
  const item = currentCase(view, cx, row);
  const pledge = activePledge(item);
  if (!pledge) {
    return fail('succession_state', 'This case has no active succession pledge');
  }
  const reason = text(row, 'reason', 500);
  const assessment = present(item.assessment, 'Assessment');
  if (assessment.revision !== pledge.assessmentRevision) {
    return fail('assessment_revised', 'Re-assess the case before arranging an alternative', 422);
  }
  const alternativeAsset = currentAsset(view, cx, row, 'alternativeAssetId');
  const alternativeSlot = currentSlot(view, cx, row, 'alternativeSlotId');
  if (alternativeAsset.id === pledge.assetId && alternativeSlot.id === pledge.slotId) {
    return fail('unchanged_succession', 'The alternative must differ from the current pledge', 422);
  }
  const issues = mismatch(alternativeAsset, assessment);
  if (issues.length) {
    return fail('equipment_mismatch', issues.join(', '), 422);
  }
  if (alternativeAsset.status !== 'available' || alternativeAsset.caseId || alternativeAsset.withdrawal) {
    return fail('unavailable', 'The alternative equipment must be free and clear');
  }
  if (otherPledgeUsesAsset(view, cx.actor.station, alternativeAsset.id, item.id)) {
    return fail('unavailable', 'Another succession already uses that alternative equipment');
  }
  if (alternativeSlot.status !== 'available' || alternativeSlot.caseId) {
    return fail('slot_state', 'The alternative appointment must be free');
  }
  assertSlotFits(alternativeSlot, item, assessment, pledge.expectedReadyAt, cx.now);
  const oldSlot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
  const movedPledge: SuccessionPledge = {
    ...pledge,
    assetId: alternativeAsset.id,
    slotId: alternativeSlot.id,
    madeAt: cx.now,
  };
  const revised: CaseRecord = {...item, version: item.version + 1, succession: movedPledge};
  const freedSlot: Slot = {
    ...oldSlot, version: oldSlot.version + 1,
    status: cx.now >= oldSlot.startsAt ? 'cancelled' : 'available',
    caseId: undefined,
  };
  const pledgedSlot: Slot = {
    ...alternativeSlot, version: alternativeSlot.version + 1, status: 'pledged', caseId: item.id,
  };
  return result(cx, 'succession-alternative-arranged', revised,
    {caseId: item.id, assetId: alternativeAsset.id, slotId: alternativeSlot.id, reason},
    [
      {kind: 'case', value: revised},
      {kind: 'slot', value: freedSlot},
      {kind: 'slot', value: pledgedSlot},
    ]);
}

export function requestRenewal(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'dispatch');
  const item = currentCase(view, cx, row);
  if (item.status !== 'on-loan') {
    return fail('case_state', 'Renewal can only be requested for an active loan');
  }
  if (item.renewal?.status === 'pending') {
    return fail('renewal_open', 'A renewal request is already awaiting a decision');
  }
  const dueAt = effectiveDueAt(item);
  if (!dueAt) {
    return fail('case_state', 'The loan has no handover record');
  }
  const requestedDueAt = instant(row, 'requestedDueAt');
  if (requestedDueAt <= dueAt) {
    return fail('invalid_time', 'A renewal must extend the current due date', 422);
  }
  const reason = text(row, 'reason', 500);
  const revised: CaseRecord = {
    ...item,
    version: item.version + 1,
    renewal: {
      requestedAt: cx.now,
      officer: cx.actor.id,
      requestedDueAt,
      reason,
      status: 'pending',
    },
  };
  return result(cx, 'renewal-requested', revised, {caseId: item.id, reason},
    [{kind: 'case', value: revised}]);
}

export function decideRenewal(view: View, cx: CommandContext, row: JsonObject): Pending {
  assertRole(cx.actor, 'supervisor');
  const item = currentCase(view, cx, row);
  if (item.status !== 'on-loan' || item.renewal?.status !== 'pending') {
    return fail('renewal_state', 'No pending renewal request exists for this loan');
  }
  const approved = boolean(row, 'approved');
  const note = text(row, 'note', 500);
  const stamp = {decidedAt: cx.now, decidedBy: cx.actor.id, decisionNote: note};
  if (!approved) {
    const revised: CaseRecord = {
      ...item, version: item.version + 1,
      renewal: {...item.renewal, status: 'rejected', ...stamp},
    };
    return result(cx, 'renewal-rejected', revised, {caseId: item.id, reason: note},
      [{kind: 'case', value: revised}]);
  }
  const handover = present(item.handover, 'Handover record');
  const assetId = present(item.hold, 'Allocation').assetId;
  const requestedDueAt = item.renewal.requestedDueAt;
  const conflicts: string[] = [];
  for (const other of view.cases.values()) {
    const pledge = activePledge(other);
    if (!pledge || pledge.assetId !== assetId) {
      continue;
    }
    const slot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
    const readyAt = addMinutes(requestedDueAt, pledge.inspectionMinutes);
    if (slot.startsAt < readyAt) {
      conflicts.push(other.id);
    }
  }
  if (conflicts.length) {
    return fail('succession_conflict',
      'Arrange an alternative or cancel the succession before approving: ' + conflicts.join(', '), 409);
  }
  const changes: Change[] = [];
  const extraAudits: {action: string; metadata: EventMeta}[] = [];
  for (const other of view.cases.values()) {
    const pledge = activePledge(other);
    if (!pledge || pledge.assetId !== assetId) {
      continue;
    }
    const updatedPledge: SuccessionPledge = {
      ...pledge,
      promisedReturnAt: requestedDueAt,
      expectedReadyAt: addMinutes(requestedDueAt, pledge.inspectionMinutes),
    };
    const adjusted: CaseRecord = {...other, version: other.version + 1, succession: updatedPledge};
    changes.push({kind: 'case', value: adjusted});
    extraAudits.push({
      action: 'succession-adjusted',
      metadata: {caseId: other.id, assetId, reason: 'renewal-approved'},
    });
  }
  const revised: CaseRecord = {
    ...item,
    version: item.version + 1,
    handover: {...handover, agreedDueAt: requestedDueAt},
    renewal: {...item.renewal, status: 'approved', ...stamp},
  };
  changes.push({kind: 'case', value: revised});
  return result(cx, 'renewal-approved', revised, {caseId: item.id, assetId, reason: note},
    changes, extraAudits);
}

export interface SuccessionBoardItem {
  readonly caseId: string;
  readonly caseVersion: number;
  readonly caseStatus: CaseRecord['status'];
  readonly pledgeStatus: SuccessionPledge['status'];
  readonly borrowerCaseId: string;
  readonly borrowerStatus?: CaseRecord['status'];
  readonly borrowerDueAt?: string;
  readonly renewalStatus?: string;
  readonly renewalRequestedDueAt?: string;
  readonly assetId: string;
  readonly assetStatus: Asset['status'];
  readonly assetAvailableSince?: string;
  readonly slotId: string;
  readonly slotStartsAt: string;
  readonly slotEndsAt: string;
  readonly promisedReturnAt: string;
  readonly inspectionMinutes: number;
  readonly expectedReadyAt: string;
  readonly confirmable: boolean;
  readonly reason?: string;
}

export interface SuccessionBoard {
  readonly evaluatedAt: string;
  readonly sequence: number;
  readonly station: string;
  readonly items: readonly SuccessionBoardItem[];
  readonly readyToConfirm: number;
  readonly blocked: number;
}

export function successionBoard(view: View, actor: Actor, at: string): SuccessionBoard {
  assertRole(actor, 'intake', 'dispatch', 'stock', 'supervisor');
  const items: SuccessionBoardItem[] = [];
  for (const item of view.cases.values()) {
    const pledge = activePledge(item);
    if (item.station !== actor.station || !pledge) {
      continue;
    }
    const asset = present(view.assets.get(pledge.assetId), 'Pledged asset');
    const slot = present(view.slots.get(pledge.slotId), 'Pledged appointment');
    const borrower = view.cases.get(pledge.borrowerCaseId);
    const evaluation = evaluatePledge(view, item, at);
    items.push({
      caseId: item.id,
      caseVersion: item.version,
      caseStatus: item.status,
      pledgeStatus: pledge.status,
      borrowerCaseId: pledge.borrowerCaseId,
      borrowerStatus: borrower?.status,
      borrowerDueAt: borrower ? effectiveDueAt(borrower) : undefined,
      renewalStatus: borrower?.renewal?.status,
      renewalRequestedDueAt: borrower?.renewal?.requestedDueAt,
      assetId: asset.id,
      assetStatus: asset.status,
      assetAvailableSince: asset.availableSince,
      slotId: slot.id,
      slotStartsAt: slot.startsAt,
      slotEndsAt: slot.endsAt,
      promisedReturnAt: pledge.promisedReturnAt,
      inspectionMinutes: pledge.inspectionMinutes,
      expectedReadyAt: pledge.expectedReadyAt,
      confirmable: evaluation.confirmable,
      reason: evaluation.reason,
    });
  }
  items.sort((left, right) =>
    left.slotStartsAt.localeCompare(right.slotStartsAt) || left.caseId.localeCompare(right.caseId));
  return {
    evaluatedAt: at,
    sequence: view.sequence,
    station: actor.station,
    items,
    readyToConfirm: items.filter(item => item.confirmable).length,
    blocked: items.filter(item => !item.confirmable).length,
  };
}
