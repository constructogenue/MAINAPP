'use client';

import { useActionState, useState, type ReactNode } from 'react';
import { Drawer, IDLE, Icon } from '@cog/design-system';
import { generateOnboardingLink } from './actions';

/** Button + drawer to generate and copy a 7-day self-serve vendor onboarding link. */
export function VendorOnboardingLink(): ReactNode {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [state, action, pending] = useActionState(generateOnboardingLink, IDLE);

  const relativePath = state.ok;
  const fullUrl =
    relativePath === null
      ? null
      : typeof window === 'undefined'
        ? relativePath
        : `${window.location.origin}${relativePath}`;

  async function copyUrl(): Promise<void> {
    if (fullUrl === null) return;
    await navigator.clipboard.writeText(fullUrl);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }

  return (
    <>
      <button type="button" className="btn" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        Onboarding link
      </button>
      <Drawer title="Self-serve vendor onboarding" open={open} onClose={() => setOpen(false)}>
        <p className="muted">
          Generate a 7-day registration link to share with a new vendor so they can enter their own legal name, GSTIN, PAN, and contact details.
        </p>
        <form action={action} className="u-mt-4">
          <button type="submit" className="btn primary" disabled={pending}>
            {pending ? 'Generating…' : fullUrl === null ? 'Generate onboarding link' : 'Generate fresh link'}
          </button>
        </form>
        {state.error !== null ? (
          <div className="notice refused u-mt-4">{state.error}</div>
        ) : null}
        {fullUrl === null ? null : (
          <div className="notice info u-mt-4">
            <p className="u-strong">Shareable link (valid for 7 days)</p>
            <p className="u-mt-2">
              <code>{fullUrl}</code>
            </p>
            <button type="button" className="btn sm u-mt-2" onClick={() => void copyUrl()}>
              {copied ? 'Copied' : 'Copy link'}
            </button>
          </div>
        )}
      </Drawer>
    </>
  );
}
