import { notFound } from 'next/navigation';

/**
 * An address no page answers. Next answers one from the root, outside every layout; asked here it is answered from this
 * segment's `not-found.tsx`, inside the signed-in shell. Not a screen: it draws nothing of its own (`e2e/routes.ts`).
 */
export default function Missing(): never {
  notFound();
}
