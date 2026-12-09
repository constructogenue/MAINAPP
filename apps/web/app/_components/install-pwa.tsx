'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from '@cog/design-system';

interface BeforeInstallPromptEvent extends Event {
  prompt(): Promise<void>;
  readonly userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
}

/** Mobile/Desktop PWA install trigger when the browser offers `beforeinstallprompt`. */
export function InstallPwa(): ReactNode {
  const [deferred, setDeferred] = useState<BeforeInstallPromptEvent | null>(null);
  const [dismissed, setDismissed] = useState(false);

  useEffect(() => {
    function onPrompt(event: Event): void {
      event.preventDefault();
      setDeferred(event as BeforeInstallPromptEvent);
    }
    window.addEventListener('beforeinstallprompt', onPrompt);
    return () => window.removeEventListener('beforeinstallprompt', onPrompt);
  }, []);

  if (deferred === null || dismissed) return null;

  async function install(): Promise<void> {
    if (deferred === null) return;
    await deferred.prompt();
    const choice = await deferred.userChoice;
    if (choice.outcome === 'accepted') setDeferred(null);
  }

  return (
    <div className="notice info u-mt-4" role="region" aria-label="Install app">
      <div className="row">
        <span>Install Construct-O-Genie on your device for faster site access.</span>
        <button type="button" className="btn primary sm" onClick={() => void install()}>
          <Icon name="plus" />
          Install app
        </button>
        <button type="button" className="btn sm" onClick={() => setDismissed(true)}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
