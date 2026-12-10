import { myEntitlements, optionalModulesOn } from '../../../../lib/may-export';
import { navFor } from '../../../../lib/nav';
import { ProjectTabs } from './project-tabs';
import type { ReactNode } from 'react';
import { projectForRender } from '../../../../lib/project-for-render';
import { NoteOpened } from '../../../_components/note-opened';
import { answer } from '@cog/design-system';

/**
 * One project. Its lifecycle is the sidebar's (`docs/design/03-navigation.html`,
 * the project's tree): no tab strip here, and no header here either — each
 * page carries the project's code as its first crumb, its section as the
 * second and its own title (`ProjectPageHeader`), so the head names the page
 * and the switcher in the bar names the project. The layout answers only for
 * a project that cannot be read: not here, or refused.
 *
 * The legacy's equivalent is `getProjectFullDossier` — one call returning
 * financials, POs, invoices, documents, drawings, DPRs, BOQ schedules and
 * recces together (`ProjectDetails.js:808`). Here each page reads only what it
 * shows, so a slow section cannot delay the rest and a refusal on one does not
 * take the page down.
 */
export default async function ProjectLayout({
  children,
  params,
}: {
  children: ReactNode;
  params: Promise<{ projectId: string }>;
}): Promise<ReactNode> {
  const { projectId } = await params;
  const [project, me, optional] = await Promise.all([projectForRender(projectId), myEntitlements(), optionalModulesOn()]);
  if (project.kind !== 'ok')
    return answer(project, { what: 'This project', backHref: '/projects', backLabel: 'Back to Projects' });
  // opened: in Recent, and the project opened last (CF-RG-10), noted once the page is on the screen. The layout stays as the
  // person moves between the project's pages, so the project is noted once a visit, not once a page
  const p = project.data;
  const pages = me.kind === 'ok' ? navFor('project', { modules: me.data.modules, actions: me.data.actions, optional }, projectId)
    .flatMap((node) => node.kind === 'section' ? [...node.pages] : node.kind === 'link' ? [node] : []) : [];
  const order = ['', '/boq', '/procurement', '/orders', '/stock', '/schedule', '/site', '/bills', '/client-billing', '/drawings', '/documents', '/team', '/handover'];
  const links = order.flatMap((part) => {
    const page = pages.find((item) => item.href === '/projects/' + projectId + part);
    return page ? [{ href: page.href, label: page.label }] : [];
  });
  return (
    <>
      <NoteOpened kind="project" id={p.id} title={`${p.code} · ${p.name}`} subtitle={p.clientName} href={`/projects/${p.id}`} projectId={p.id} />
      {links.length > 1 ? <ProjectTabs links={links} /> : null}
      {children}
    </>
  );
}
