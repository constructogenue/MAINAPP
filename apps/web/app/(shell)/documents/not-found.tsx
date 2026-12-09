import { NotFoundState } from '@cog/design-system';
import type { ReactNode } from 'react';

/** A document this login cannot have, or none by that id: said inside the shell, with the way back to the documents (CF-MNY-12). */
export default function DocumentNotFound(): ReactNode {
  return <NotFoundState what="This document" backHref="/documents" backLabel="Back to the documents" />;
}
