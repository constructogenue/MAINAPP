'use server';

import { revalidatePath } from 'next/cache';
import { API_ROUTES } from '@cog/contracts';
import { apiAsCaller } from '../../../../../lib/api';
import { failed, load, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { MoneyInputError, formatBasisPoints, parsePercentToBasisPoints, parseRupeesToWire, parseWholeNumber } from '@cog/money';
import { rereadOnConflict } from '../../../../../lib/conflict';
import { plainRefusal } from '../../../../../lib/plain-refusal';

/** The contract value's refusals in the screen's words (D-16). */
const VALUE = { 'Contract value': {} } as const;

export async function saveAgreement(
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  if (projectId === '') return failed('A project is required.');

  const value = text(form, 'contractValue');
  let contractValuePaise: string | null = null;
  if (value !== '') {
    try {
      contractValuePaise = parseRupeesToWire(value, 'Contract value');
    } catch (error) {
      // the parser's own words: the field and the reason (CF-RG-102)
      if (error instanceof MoneyInputError) return failed(plainRefusal(error, VALUE));
      throw error;
    }
  }

  const result = await load(await apiAsCaller(), API_ROUTES.saveAgreement, {
    params: { projectId },
    body: {
      engagementType: text(form, 'engagementType'),
      contractValuePaise,
      notes: text(form, 'notes'),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}/commercials`);
  return succeeded('Saved.');
}

/**
 * Parse the schedule out of one text area.
 *
 * `name | share % | what releases it`, one per line. The share goes through
 * `parsePercentToBasisPoints` — the app does no arithmetic on a rate, for the
 * same reason it does none on money, and `12.5 * 100` is 1250.0000000000002
 * before anybody rounds it.
 */
export async function setStages(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  if (projectId === '') return failed('A project is required.');
  // the schedule this page read (CF-RG-81)
  let expectedStagesVersion: number;
  try {
    expectedStagesVersion = parseWholeNumber(text(form, 'expectedStagesVersion'), 'Version');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed('This page lost track of the schedule it showed. Reload it.');
    throw error;
  }

  const lines = text(form, 'stages')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');

  const stages: { name: string; trigger: string; shareBp: number }[] = [];
  for (const [index, line] of lines.entries()) {
    const parts = line.split('|').map((p) => p.trim());
    const name = parts[0] ?? '';
    const share = parts[1] ?? '';
    if (name === '' || share === '') {
      return failed(`Line ${String(index + 1)} needs a name and a share, separated by a bar.`);
    }
    let shareBp: number;
    try {
      shareBp = parsePercentToBasisPoints(share, `line ${String(index + 1)}`);
    } catch {
      return failed(`Line ${String(index + 1)}: "${share}" is not a percentage.`);
    }
    if (shareBp < 1 || shareBp > 10_000) {
      return failed(`Line ${String(index + 1)}: a share is between 0.01% and 100%.`);
    }
    stages.push({ name, shareBp, trigger: parts[2] ?? '' });
  }

  const result = await load(await apiAsCaller(), API_ROUTES.setAgreementStages, {
    params: { projectId },
    body: { expectedStagesVersion, stages },
  });
  if (result.kind !== 'ok') {
    rereadOnConflict(result, `/projects/${projectId}/commercials`);
    return refused(result);
  }

  revalidatePath(`/projects/${projectId}/commercials`);
  // What the stages come to is the server's figure (`allocatedBp`), the one it
  // signs against — never a sum made here (later-list item 8, ARCHITECTURE §4).
  const saved = await load(await apiAsCaller(), API_ROUTES.agreementForProject, { params: { projectId } });
  const total = saved.kind === 'ok' ? (saved.data.agreement?.allocatedBp ?? null) : null;
  if (total === null) return succeeded('Saved.');
  return succeeded(
    total === 10_000
      ? 'Saved. The stages come to 100%, so the agreement can be signed.'
      : `Saved. They come to ${formatBasisPoints(total)} — signing is refused until they come to 100%.`,
  );
}

export async function setStatus(_previous: ActionState, form: FormData): Promise<ActionState> {
  const projectId = text(form, 'projectId');
  const status = text(form, 'status');
  if (projectId === '') return failed('A project is required.');
  if (status !== 'issued' && status !== 'signed') return failed('Say where it has got to.');

  const signedOn = text(form, 'signedOn');
  const result = await load(await apiAsCaller(), API_ROUTES.setAgreementStatus, {
    params: { projectId },
    body: { status, signedOn: signedOn === '' ? null : signedOn },
  });
  if (result.kind !== 'ok') return refused(result);

  // Signing sets what the project's contract is worth: every page under it, the list, and Today show that figure.
  revalidatePath(`/projects/${projectId}`, 'layout');
  revalidatePath('/projects');
  revalidatePath('/');
  return succeeded(
    status === 'signed' ? 'Recorded as signed. The schedule is fixed now.' : 'Recorded as issued.',
  );
}
