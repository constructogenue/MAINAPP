import type { ReactNode } from 'react';
import { ACTIONS, MODULES } from '@cog/contracts';
import { Notice, PageHeader } from '@cog/design-system';
import type { RouteEntry } from '../../lib/routes';

const MODULE_LABEL: Readonly<Record<string, string>> = Object.fromEntries(MODULES.map((m) => [m.key, m.label]));
const ACTION_LABEL: Readonly<Record<string, string>> = Object.fromEntries(ACTIONS.map((a) => [a.key, a.label]));

/**
 * What a screen outside the person's role draws instead of itself (N-01).
 *
 * The rule is the route manifest's (`lib/routes.ts`), the one the menus are drawn by: a screen whose module the role
 * does not reach is **Not here**, one whose module it reaches but whose action it does not hold is **Refused**, the
 * same titles a NOT_FOUND and a FORBIDDEN answer draw everywhere else (`Refusal`). The server refuses the screen's
 * data on its own (`route-grants.ts`); this is the screen saying so once, plainly, instead of a page of refused panels.
 * The screen's name is not drawn: a record or a list the person may not see should not be confirmed by its title.
 */
export function OutOfReach({ rule, reason }: { rule: RouteEntry; reason: 'module' | 'action' }): ReactNode {
  const label = reason === 'module' ? MODULE_LABEL[rule.module ?? ''] : ACTION_LABEL[rule.action ?? ''];
  return (
    <>
      <PageHeader title="Outside your role" />
      <Notice tone="bad" title={reason === 'module' ? 'Not here' : 'Refused'}>
        {`This screen needs the "${label ?? 'a'}" permission, which your role does not have. Ask an administrator if that should change.`}
      </Notice>
    </>
  );
}
