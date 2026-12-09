import type { ReactNode } from 'react';
import { Notice } from '@cog/design-system';
import { verifyVendorOnboardingToken } from '../../../lib/onboarding-token';
import { VendorOnboardingForm } from './form';

export const metadata = { title: 'Vendor Onboarding · Construct-O-Genie' };
export const dynamic = 'force-dynamic';

export default async function VendorOnboardingPage({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<ReactNode> {
  const { token } = await params;
  const verified = verifyVendorOnboardingToken(token);

  return (
    <main className="signin">
      <section className="panel">
        <div className="card-b">
          <h1>Vendor Onboarding</h1>
          <p className="subtitle u-mb-9">
            Register your company details with the project team.
          </p>
          {verified === null ? (
            <Notice tone="warn" title="Link expired or invalid">
              This onboarding link is no longer valid. Ask the procurement team to share a fresh link.
            </Notice>
          ) : (
            <VendorOnboardingForm token={token} />
          )}
        </div>
      </section>
    </main>
  );
}
