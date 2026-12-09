'use client';

import { CrashState } from '@cog/design-system';
import { useRouter } from 'next/navigation';
import { startTransition, type ReactNode } from 'react';

/** A page that threw, inside the signed-in shell, so its navigation stays. */
export default function PageError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }): ReactNode {
  const router = useRouter();
  // drawn below the bar in place of a screen: it is the main landmark, as a screen's content is (CF-RG-91)
  return (
    <main className="p-body">
    <CrashState
      {...(error.digest === undefined ? {} : { digest: error.digest })}
      // the page again from the server, as what threw is usually there
      reset={() =>
        startTransition(() => {
          router.refresh();
          reset();
        })
      }
      home={{ href: '/', label: 'Go to your projects' }}
    />
    </main>
  );
}
