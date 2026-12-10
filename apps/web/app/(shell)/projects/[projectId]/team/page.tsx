import { projectForRender } from '../../../../../lib/project-for-render';
import { myEntitlements } from '../../../../../lib/may-export';
import { API_ROUTES } from '@cog/contracts';
import { Empty, Notice, Pager, Refusal, Section, UnreachableState, indiaDay, load } from '@cog/design-system';
import { apiAsCaller } from '../../../../../lib/api';
import { ProjectHead } from '../header';
import { AddMemberForm, RemoveMemberButton } from './forms';

export const metadata = { title: 'Team · Project' };

/**
 * Who is on this project.
 *
 * `project_team` was one of the seventeen modules a role can be granted, with
 * no table behind it — a screen that could be permitted and did not exist.
 *
 * **This screen is scoped more narrowly than every other screen in the app.**
 * Everywhere else, being in the tenant is enough and row-level security does
 * the work. Here the server also asks whether the caller is on THIS project,
 * and answers 404 if not — a 403 would confirm the project exists and that
 * somebody else is on it, which across work for competing clients is worth
 * knowing.
 *
 * So a "not found" below is not necessarily a missing project. It is the same
 * answer for a project that is not yours, deliberately. The screen tells the two
 * apart only by the project's own header, which every page under a project reads
 * and which answers whoever reaches the project (N-04): a project that reads is
 * one the person is not on, and the screen says so instead of "no such project".
 */
export default async function ProjectTeamPage({
  params,
  searchParams,
}: {
  params: Promise<{ projectId: string }>;
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const { projectId } = await params;
  const asked = (await searchParams)['new'] === '1';
  const client = await apiAsCaller();
  const [team, project, me] = await Promise.all([
    load(client, API_ROUTES.projectTeam, { params: { projectId } }),
    projectForRender(projectId),
    myEntitlements(),
  ]);
  // adding people answers to `manage_users` (`team.ts`): the form is drawn only for who holds it
  const mayManage = me.kind === 'ok' && me.data.actions.includes('manage_users');
  // every active staff login, unpaged, for who holds `manage_users`: the picker searches them
  const people = mayManage ? await load(client, API_ROUTES.colleagues, {}) : null;

  if (team.kind === 'unreachable') return <UnreachableState />;
  if (team.kind === 'refused' && team.error.code === 'NOT_FOUND' && project.kind === 'ok') {
    return (
      <>
        <ProjectHead projectId={projectId} section="People" title="Team" />
        <Notice tone="neutral" title="You are not on this project">
          You are not on the team: it is shown to the people on it, and to those who manage people and roles. Ask
          one of them if you should be added.
        </Notice>
      </>
    );
  }
  if (team.kind === 'refused') return <Refusal error={team.error} />;

  return (
    <>
      <ProjectHead projectId={projectId} section="People" title="Team" />
    <Section bare title="Team">
      <div className="card-b">
        {team.data.items.length === 0 ? (
          <Empty illustration="projects" title="Nobody is on this project yet">
            {mayManage
              ? 'Add the people working on it below. Being on a project does not by itself let anyone add to it.'
              : 'Membership decides who can see this project\u2019s team, and adding people needs someone who manages people and roles.'}
          </Empty>
        ) : (
          <>
            {/* Person · On this project · Added — priority: identity never
                drops, "on this project" (the role) is the decision column,
                "added" is reference and drops first. */}
            <div className="tbl-wrap">
              <table className="tbl" data-priority>
                <thead>
                  <tr>
                    <th data-p="1">Person</th>
                    <th data-p="2">On this project</th>
                    <th data-p="4">Added</th>
                    {mayManage ? <th data-p="1"><span className="sr-only">Actions</span></th> : null}
                  </tr>
                </thead>
                <tbody>
                  {team.data.items.map((member) => (
                    <tr key={member.id}>
                      <td data-p="1">{member.email}</td>
                      <td data-p="2">
                        {member.designation === '' ? (
                          <span className="muted">—</span>
                        ) : (
                          member.designation
                        )}
                      </td>
                      <td className="muted" data-p="4">
                        {indiaDay(member.addedAt)}
                      </td>
                      {mayManage ? (
                        <td data-p="1">
                          <RemoveMemberButton projectId={projectId} principalId={member.principalId} who={member.email} />
                        </td>
                      ) : null}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <Pager
              shown={{ from: 1, to: team.data.items.length }}
              of={team.data.items.length}
              unit="members"
            />
          </>
        )}
      </div>
    </Section>
    {people?.kind === 'ok' ? (
      <Section bare title="Add a member">
        <div className="card-b">
          <AddMemberForm
            projectId={projectId}
            people={people.data.items
              .filter((p) => !team.data.items.some((m) => m.principalId === p.id))
              .map((p) => ({ id: p.id, name: p.displayName === null ? p.email : `${p.displayName} · ${p.email}` }))}
          />
        </div>
      </Section>
    ) : null}
    {people?.kind === 'refused' ? <Refusal error={people.error} /> : null}
    {people?.kind === 'unreachable' ? <Notice tone="warn" title="The people did not load">The API is not reachable, so nobody can be added just now.</Notice> : null}
    {/* the side nav's "Add a person" and the Overview's "Add a member" come here, whoever pressed them */}
    {!mayManage && asked ? (
      <Notice tone="neutral" title="Not yours to add">
        Adding people to a project is for those who manage people and roles.
      </Notice>
    ) : null}
    </>
  );
}
