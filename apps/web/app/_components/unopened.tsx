import type { ReactNode } from 'react';
import { Notice, Refusal, type Loaded } from '@cog/design-system';

/**
 * What stops the record an address names from opening, said rather than drawn as nothing (CF-MNY-08): the API did not
 * answer, it refused for its own reason, or there is no such record to open (`notFound`, the page's own sentence of where
 * it looked). Nothing when there was nothing to look for, or the record was found.
 */
export function Unopened({ sought, noun, notFound }: { sought: Loaded<unknown> | null; noun: string; notFound: ReactNode }): ReactNode {
  if (sought === null || (sought.kind === 'ok' && sought.data !== null)) return null;
  if (sought.kind === 'unreachable') {
    return (
      <Notice tone="bad" title={`The ${noun} could not be opened`}>
        The service did not answer, so the {noun} could not be read. Try again in a moment.
      </Notice>
    );
  }
  if (sought.kind === 'refused') return <Refusal error={sought.error} />;
  return (
    <Notice tone="warn" title={`That ${noun} could not be found`}>
      {notFound}
    </Notice>
  );
}
