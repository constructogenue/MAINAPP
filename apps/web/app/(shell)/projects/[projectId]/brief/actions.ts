'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../../lib/api';
import {
  failed,
  load,
  refused,
  succeeded,
  text,
  type ActionState,
  wholeOrNull,
} from '@cog/design-system';
import { MoneyInputError, parseRupeesToWire, parseWholeNumber } from '@cog/money';
import { rereadOnConflict } from '../../../../../lib/conflict';
import { plainRefusal } from '../../../../../lib/plain-refusal';

/** The budget fields' refusals in the screen's words (D-16). */
const BUDGET = { 'Budget from': {}, 'Budget to': {} } as const;

/**
 * An amount a person typed, as wire paise or as nothing.
 *
 * Empty means **absent**, not zero. The legacy writes
 * `Number(payload.budgetMin ?? 0)`, which makes "we have not discussed the
 * budget" and "the budget is nothing" the same row, and the second one is a
 * statement nobody made.
 */
function amountOrNull(raw: string, field: string): string | null | { readonly refusal: string } {
  const trimmed = raw.trim();
  if (trimmed === '') return null;
  try {
    return parseRupeesToWire(trimmed, field);
  } catch (error) {
    // the parser's own words name the field and say why ("Budget to: "1000.555" has more precision than this field holds"):
    // one sentence for every refusal said neither (CF-RG-102)
    if (error instanceof MoneyInputError) return { refusal: plainRefusal(error, BUDGET) };
    throw error;
  }
}

function dateOrNull(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

export async function saveBrief(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  if (projectId === '') return failed('A project is required.');

  const min = amountOrNull(text(form, 'budgetMin'), 'Budget from');
  const max = amountOrNull(text(form, 'budgetMax'), 'Budget to');
  if (typeof min === 'object' && min !== null) return failed(min.refusal);
  if (typeof max === 'object' && max !== null) return failed(max.refusal);
  // the brief this page read (CF-RG-86): none and 0 for a first one
  const readId = text(form, 'expectedBriefId');
  let readEdit: number;
  try {
    readEdit = parseWholeNumber(text(form, 'expectedEditVersion'), 'Version');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed('This page lost track of the brief it showed. Reload it.');
    throw error;
  }
  if (readEdit < 0) return failed('This page lost track of the brief it showed. Reload it.');

  const result = await load(await apiAsCaller(), API_ROUTES.saveBrief, {
    params: { projectId },
    body: {
      expectedBriefId: readId === '' ? null : readId,
      expectedEditVersion: readEdit,
      engagementType: text(form, 'engagementType'),
      scopeSummary: text(form, 'scopeSummary'),
      budgetMinPaise: min,
      budgetMaxPaise: max,
      targetStartDate: dateOrNull(text(form, 'targetStartDate')),
      targetCompletionDate: dateOrNull(text(form, 'targetCompletionDate')),
      approvalAuthority: text(form, 'approvalAuthority'),
    },
  });
  if (result.kind !== 'ok') {
    rereadOnConflict(result, `/projects/${projectId}/brief`);
    return refused(result);
  }

  revalidatePath(`/projects/${projectId}/brief`);
  // The message says which version it landed on, because the whole point of the
  // rule is that saving a change to an acknowledged brief does something other
  // than what "save" usually does.
  return succeeded(
    result.data.version === 1
      ? 'Saved as version 1.'
      : `Saved as version ${String(result.data.version)}.`,
  );
}

export async function issueBrief(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const briefId = text(form, 'briefId');
  const projectId = text(form, 'projectId');
  const status = text(form, 'status');
  if (briefId === '' || projectId === '') return failed('A brief is required.');
  // only the client acknowledges, from their own portal (RPT-D-27); staff record a version as issued
  if (status !== 'issued') return failed('A brief is recorded here as issued; the client acknowledges it.');

  const result = await load(await apiAsCaller(), API_ROUTES.setBriefStatus, {
    params: { briefId },
    body: { status },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded(
    'Recorded as issued.',
  );
}

export async function saveRoom(_previous: ActionState, form: FormData): Promise<ActionState> {
  const briefId = text(form, 'briefId');
  const projectId = text(form, 'projectId');
  const roomName = text(form, 'roomName');
  if (briefId === '' || projectId === '') return failed('A brief is required.');
  if (roomName === '') return failed('A room needs a name.');

  const areaRaw = text(form, 'areaSqft');
  const headRaw = text(form, 'headcount');
  const area = areaRaw === '' ? null : wholeOrNull(areaRaw);
  const headcount = headRaw === '' ? null : wholeOrNull(headRaw);
  if (areaRaw !== '' && area === null) return failed('An area is a whole number of square feet.');
  if (headRaw !== '' && headcount === null) return failed('A headcount is a whole number.');

  const result = await load(await apiAsCaller(), API_ROUTES.saveBriefRoom, {
    params: { briefId },
    body: {
      roomName,
      areaSqft: area,
      headcount,
      purpose: text(form, 'purpose'),
      requirements: text(form, 'requirements'),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded(`${roomName} saved.`);
}

export async function addStatement(_previous: ActionState, form: FormData): Promise<ActionState> {
  const briefId = text(form, 'briefId');
  const projectId = text(form, 'projectId');
  const body = text(form, 'body');
  const kind = text(form, 'kind');
  if (briefId === '' || projectId === '') return failed('A brief is required.');
  if (body === '') return failed('There is nothing to add.');
  if (
    kind !== 'decision_maker' &&
    kind !== 'client_supplied' &&
    kind !== 'assumption' &&
    kind !== 'exclusion'
  ) {
    return failed('Choose what kind of statement this is.');
  }

  const result = await load(await apiAsCaller(), API_ROUTES.addBriefStatement, {
    params: { briefId },
    body: { kind, body },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded('Added.');
}

/** Remove a room from the brief (CF-PRJ-25): a mistyped one is taken away, not left beside the right one. */
export async function removeBriefRoom(projectId: string, briefId: string, roomId: string, _previous: ActionState, _form: FormData): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.removeBriefRoom, { params: { briefId, roomId } });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded('Removed.');
}

/** Remove a statement from the brief (CF-PRJ-25). */
export async function removeBriefStatement(
  projectId: string,
  briefId: string,
  statementId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.removeBriefStatement, { params: { briefId, statementId } });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded('Removed.');
}

/** Correct a room's name, by the room (CF-PRJ-25): saving the right name as a room would make a second one. */
export async function renameBriefRoom(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  const briefId = text(form, 'briefId');
  const roomId = text(form, 'roomId');
  const roomName = text(form, 'roomName').trim();
  if (projectId === '' || briefId === '' || roomId === '') return failed('A room is required.');
  if (roomName === '') return failed('A room needs a name.');
  const result = await load(await apiAsCaller(), API_ROUTES.renameBriefRoom, { params: { briefId, roomId }, body: { roomName } });
  if (result.kind !== 'ok') return refused(result);
  revalidatePath(`/projects/${projectId}/brief`);
  return succeeded(`Renamed ${roomName}.`);
}
