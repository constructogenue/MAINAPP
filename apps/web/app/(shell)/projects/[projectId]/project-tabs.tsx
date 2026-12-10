'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';

export function ProjectTabs({ links }: { links: { href: string; label: string }[] }) {
  const path = usePathname();
  return <nav className="workspace-links" aria-label="Project sections">
    {links.map(({ href, label }, i) => (
      <Link key={href} href={href} aria-current={path === href || (i > 0 && path.startsWith(href + '/')) ? 'page' : undefined}>{label}</Link>
    ))}
  </nav>;
}
