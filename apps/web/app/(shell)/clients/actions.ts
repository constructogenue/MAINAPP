'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { API_ROUTES } from '@cog/contracts';
import {
  failed,
  load,
  optionalText,
  refused,
  succeeded,
  text,
  type ActionState,
} from '@cog/design-system';
import { apiAsCaller } from '../../../lib/api';

function optionalUpper(form: FormData, name: string): string | undefined {
  const value = optionalText(form, name);
  return value === undefined ? undefined : value.toUpperCase();
}

export async function createClientAction(_previous: ActionState, form: FormData): Promise<ActionState> {
  const name = text(form, 'name');
  if (name.length === 0) return failed('Client name is required.');

  const gstin = optionalUpper(form, 'gstin');
  const pan = optionalUpper(form, 'pan');
  const code = optionalText(form, 'code');
  const companyName = optionalText(form, 'companyName');
  const contactPerson = optionalText(form, 'contactPerson');
  const email = optionalText(form, 'email');
  const phone = optionalText(form, 'phone');
  const billingAddress = optionalText(form, 'billingAddress');
  const city = optionalText(form, 'city');
  const state = optionalText(form, 'state');
  const pincode = optionalText(form, 'pincode');
  const paymentTerms = optionalText(form, 'paymentTerms');
  const notes = optionalText(form, 'notes');
  const statusVal = optionalText(form, 'status');
  const onboardingVal = optionalText(form, 'onboardingStatus');

  const result = await load(await apiAsCaller(), API_ROUTES.createClient, {
    body: {
      name,
      ...(code !== undefined ? { code } : {}),
      ...(companyName !== undefined ? { companyName } : {}),
      ...(contactPerson !== undefined ? { contactPerson } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(phone !== undefined ? { phone } : {}),
      ...(gstin !== undefined ? { gstin } : {}),
      ...(pan !== undefined ? { pan } : {}),
      ...(billingAddress !== undefined ? { billingAddress } : {}),
      ...(city !== undefined ? { city } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(pincode !== undefined ? { pincode } : {}),
      ...(paymentTerms !== undefined ? { paymentTerms } : {}),
      ...(notes !== undefined ? { notes } : {}),
      status: statusVal === 'inactive' || statusVal === 'onboarding' ? statusVal : 'active',
      onboardingStatus: onboardingVal === 'invited' || onboardingVal === 'completed' ? onboardingVal : 'pending',
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/clients');
  return succeeded(`${result.data.code} — ${result.data.name} added.`);
}

export async function updateClientAction(
  clientId: string,
  _previous: ActionState,
  form: FormData,
): Promise<ActionState> {
  const name = text(form, 'name');
  if (name.length === 0) return failed('Client name is required.');

  const gstin = optionalUpper(form, 'gstin');
  const pan = optionalUpper(form, 'pan');

  const result = await load(await apiAsCaller(), API_ROUTES.updateClient, {
    params: { clientId },
    body: {
      name,
      code: text(form, 'code'),
      companyName: text(form, 'companyName'),
      contactPerson: text(form, 'contactPerson'),
      email: text(form, 'email'),
      phone: text(form, 'phone'),
      gstin: gstin ?? '',
      pan: pan ?? '',
      billingAddress: text(form, 'billingAddress'),
      city: text(form, 'city'),
      state: text(form, 'state'),
      pincode: text(form, 'pincode'),
      paymentTerms: text(form, 'paymentTerms'),
      status: (optionalText(form, 'status') as 'active' | 'inactive' | 'onboarding' | undefined) ?? 'active',
      onboardingStatus: (optionalText(form, 'onboardingStatus') as 'pending' | 'invited' | 'completed' | undefined) ?? 'pending',
      notes: text(form, 'notes'),
    },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/clients');
  revalidatePath(`/clients/${clientId}`);
  return succeeded(`${result.data.name} updated.`);
}

export async function deleteClientAction(
  clientId: string,
  _previous: ActionState,
  _form: FormData,
): Promise<ActionState> {
  const result = await load(await apiAsCaller(), API_ROUTES.deleteClient, {
    params: { clientId },
  });
  if (result.kind !== 'ok') return refused(result);

  revalidatePath('/clients');
  redirect('/clients');
}
