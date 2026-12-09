import type { ReactNode } from 'react';
import Link from 'next/link';
import { API_ROUTES } from '@cog/contracts';
import { NotFoundState, Notice, Section, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../lib/api';
import { callerActions } from '../../../../lib/may-export';
import { ProjectHead } from './header';

/**
 * What an optional workflow's page draws when the API answers it 404 (CF-PRJ-19).
 *
 * A tenant that has the workflow switched off gets 404 from all of its routes, because there is nothing there; read as
 * "This page could not be found", that looks like a broken link. So the page asks the tenant's own module list: with
 * the workflow off it keeps the project header and says it is switched off and who switches it on. Anything else (a
 * project that is not there, or not this tenant's) is the not-found state it always was.
 */
export async function NotFoundOrSwitchedOff({
  projectId,
  moduleKey,
  section,
  title,
  tabs,
}: {
  projectId: string;
  /** The optional workflow the page belongs to (`lib/routes.ts`, `optional`). */
  moduleKey: string;
  section: string;
  title: string;
  /** The header's tabs, for a page reached through another (the procurement plan, through Orders). */
  tabs?: ReactNode;
}): Promise<ReactNode> {
  const modules = await load(await apiAsCaller(), API_ROUTES.modules, {});
  const workflow = modules.kind === 'ok' ? modules.data.items.find((m) => m.key === moduleKey) : undefined;
  if (workflow === undefined || workflow.enabled) {
    return <NotFoundState what="This page" backHref={`/projects/${projectId}`} backLabel="Back to the project" />;
  }
  // Settings › Modules is `manage_settings`'s: a link there for anyone else would end at "Refused"
  const maySwitch = (await callerActions())?.includes('manage_settings') ?? false;
  return (
    <>
      <ProjectHead projectId={projectId} section={section} title={title} {...(tabs === undefined ? {} : { tabs })} />
      <Section bare title={title}>
        <div className="card-b">
          <Notice tone="neutral" title={`${workflow.title} is switched off`}>
            This firm has {workflow.title} switched off, so nothing of it is shown here; nothing recorded under it has been
            removed. An administrator switches it on in{' '}
            {maySwitch ? <Link href="/settings/modules">Settings › Modules</Link> : 'Settings › Modules'}.
          </Notice>
        </div>
      </Section>
    </>
  );
}
