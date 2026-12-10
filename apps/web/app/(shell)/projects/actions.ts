'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES, projectState } from '@cog/contracts';
import { MoneyInputError, parseRupeesToWire } from '@cog/money';
import { apiAsCaller } from '../../../lib/api';
import { failed, idempotencyKeyFrom, load, optionalText, refused, succeeded, text, type ActionState } from '@cog/design-system';
import { projectStateLabel } from './vocabulary';

/**
 * Creating a project.
 *
 * The contract value is typed in rupees and converted by `parseRupeesToWire` —
 * a string decimal shift in `packages/money`, not `value * 100` in a browser.
 * `1234.56` through a float is `123455.99999999999`, and the rounding that
 * hides it works for some values and not others.
 *
 * The id is issued by the server and never supplied.
 */
export async function createProject(_previous: ActionState, form: FormData): Promise<ActionState> {
  const code = optionalText(form, 'code');
  const name = text(form, 'name');
  const clientName = text(form, 'clientName');
  if (name.length === 0 || clientName.length === 0) {
    return failed('Name and client are both required.');
  }

  const typedValue = optionalText(form, 'originalValue');
  let originalValue: string | null = null;
  try {
    if (typedValue !== undefined) originalValue = parseRupeesToWire(typedValue, 'Contract value');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.createProject, {
    body: { ...(code === undefined ? {} : { code }), name, clientName, originalValue },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/projects');
  revalidatePath('/');
  return succeeded(`${result.data.code} created.`);
}

/**
 * Move a project to its next state.
 *
 * The button that calls this is one the server offered (`project.moves`), so
 * the ordinary path never sees a refusal; the server still holds the rule and
 * refuses a stale button with CONFLICT, which is what the message reports.
 */
export async function moveProject(
  projectId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const state = projectState.safeParse(text(form, 'state'));
  if (!state.success) return failed('That is not a state a project can be moved to.');

  const result = await load(await apiAsCaller(), API_ROUTES.setProjectState, {
    params: { projectId },
    body: { state: state.data },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath(`/projects/${projectId}`);
  revalidatePath('/projects');
  revalidatePath('/');
  return succeeded(`${result.data.code} is now ${projectStateLabel(result.data.state).toLowerCase()}.`);
}

export async function deleteProjectAction(
  projectId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.deleteProject, {
    params: { projectId },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/projects');
  revalidatePath('/');
  redirect('/projects');
}

export async function updateProjectAction(
  projectId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const code = text(form, 'code');
  const name = text(form, 'name');
  const clientName = text(form, 'clientName');
  if (code.length === 0 || name.length === 0 || clientName.length === 0) {
    return failed('Code, name and client are all required.');
  }

  const typedValue = optionalText(form, 'originalValue');
  let originalValue: string | null = null;
  try {
    if (typedValue !== undefined) originalValue = parseRupeesToWire(typedValue, 'Contract value');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const result = await load(await apiAsCaller(), API_ROUTES.updateProject, {
    params: { projectId },
    body: { code, name, clientName, originalValue },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/projects');
  revalidatePath(`/projects/${projectId}`);
  revalidatePath('/');
  return succeeded('Project details updated.');
}

export async function recordProjectInflowAction(
  projectId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const receivedOn = text(form, 'receivedOn');
  if (!receivedOn) return failed('Received date is required.');

  let amount: string;
  let tdsDeducted = '0';
  try {
    amount = parseRupeesToWire(text(form, 'amount'), 'Inflow amount');
    const rawTds = optionalText(form, 'tdsDeducted');
    if (rawTds !== undefined) tdsDeducted = parseRupeesToWire(rawTds, 'TDS deducted');
  } catch (error) {
    if (error instanceof MoneyInputError) return failed(error.message);
    throw error;
  }

  const mode = optionalText(form, 'mode') ?? 'NEFT';
  const reference = optionalText(form, 'reference') ?? '';
  const notes = optionalText(form, 'notes') ?? '';

  const res = await load(await apiAsCaller(), API_ROUTES.recordProjectInflow, {
    idempotencyKey: idempotencyKeyFrom(form),
    params: { projectId },
    body: { receivedOn, amount, tdsDeducted, mode, reference, notes },
  });
  if (res.kind !== 'ok') return refused(res);

  revalidatePath(`/projects/${projectId}`);
  revalidatePath('/projects');
  revalidatePath('/');
  return succeeded('Client inflow recorded.');
}
