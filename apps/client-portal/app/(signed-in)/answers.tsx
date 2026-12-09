'use client';

import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';
import { ActionAnswers } from '@cog/design-system';

/**
 * Where a decision's answer is said when the card that held it has gone (CF-RG-23). A variation decided leaves "Needs your
 * sign-off" in the same commit that carries the answer, and the form's own message goes with the card.
 */
export function PortalAnswers(): ReactNode {
  return <ActionAnswers place={usePathname()} />;
}
