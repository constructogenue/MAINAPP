import type { ReactNode } from 'react';
import { SettingsTabs } from './settings-tabs';

/**
 * Settings — the hub the gear opens, and the pages its cards open
 * (`docs/design/11-settings.html`). Every settings route shares the top
 * section tab bar so switching between Company, People, Roles, Approvals,
 * Numbering, Tax, Modules, and Audit takes one click.
 */
export default function SettingsLayout({ children }: { children: ReactNode }): ReactNode {
  return (
    <>
      <SettingsTabs />
      {children}
    </>
  );
}
