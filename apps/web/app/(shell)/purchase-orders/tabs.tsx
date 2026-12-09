import type { ReactNode } from 'react';

/**
 * Inside a project, Orders carries the procurement plan as its second tab (06-projects, the twins) — while the tenant
 * has the procurement plan switched on. With it off the plan's page is not found, so there is no tab to it (CF-RG-90).
 */
export function OrdersTabs({ projectId, current, planOn }: { projectId: string; current: 'orders' | 'plan'; planOn: boolean }): ReactNode {
  return (
    <nav className="subtabs" aria-label="Views">
      <a href={`/projects/${projectId}/orders`} {...(current === 'orders' ? { 'aria-current': 'page' as const } : {})}>
        Orders
      </a>
      {planOn ? (
        <a href={`/projects/${projectId}/procurement`} {...(current === 'plan' ? { 'aria-current': 'page' as const } : {})}>
          Plan
        </a>
      ) : null}
    </nav>
  );
}
