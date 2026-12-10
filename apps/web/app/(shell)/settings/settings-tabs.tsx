'use client';

import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';

const TABS = [
  { href: '/settings', label: 'Overview', exact: true },
  { href: '/settings/company', label: 'Company' },
  { href: '/settings/people', label: 'People' },
  { href: '/settings/roles', label: 'Roles' },
  { href: '/settings/approvals', label: 'Approvals' },
  { href: '/settings/number-series', label: 'Numbering' },
  { href: '/settings/tax', label: 'Tax & TDS' },
  { href: '/settings/trade-packages', label: 'Trade packages' },
  { href: '/settings/modules', label: 'Modules' },
  { href: '/settings/tally', label: 'Tally' },
  { href: '/settings/client-access', label: 'Client access' },
  { href: '/settings/vendor-access', label: 'Vendor access' },
  { href: '/settings/inventory', label: 'Stock locations' },
  { href: '/settings/terminology', label: 'Terminology' },
  { href: '/settings/audit', label: 'Audit log' },
] as const;

export function SettingsTabs(): ReactNode {
  const pathname = usePathname();
  return (
    <nav className="subtabs" aria-label="Settings sections">
      {TABS.map((t) => {
        const active = 'exact' in t && t.exact ? pathname === t.href : pathname === t.href || pathname.startsWith(`${t.href}/`);
        return (
          <Link key={t.href} href={t.href} {...(active ? { 'aria-current': 'page' as const } : {})}>
            {t.label}
          </Link>
        );
      })}
    </nav>
  );
}
