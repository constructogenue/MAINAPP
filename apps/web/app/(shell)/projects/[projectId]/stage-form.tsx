'use client';

import type { ReactNode } from 'react';
import { ActionButton } from '@cog/design-system';
import { moveProject } from '../actions';
import { projectMoveLabel, projectStateLabel } from '../vocabulary';

/** The states nothing moves a project out of (`services/projects/src/domain/project-state.ts`: `closed: [], lost: []`). */
const FINAL: ReadonlySet<string> = new Set(['lost', 'closed']);

/**
 * One button per move the server offered. `project.moves` is the server's
 * rule; this renders exactly those, and which moves there are is decided only
 * there. A final state offers nothing, and says so where the buttons would be.
 *
 * What this decides is when to ask first. A move to a final state cannot be
 * undone, and after it every write on the project is refused: its button asks,
 * naming the project and that (CF-PRJ-05). `FINAL` names those states as the
 * domain does; were a state added there that nothing leaves, a move to it would
 * be offered without asking until it is named here too, and the server would
 * still hold it final.
 * The answer is said beside the button, or at the top of the page when the
 * move takes the button away (`ActionButton`, `stranded.ts`).
 */
export function StageForms({
  projectId,
  code,
  moves,
}: {
  projectId: string;
  /** The project's code, which the confirmation names. */
  code: string;
  moves: readonly string[];
}): ReactNode {
  const visibleMoves = moves.filter((state) => state !== 'lost');
  if (visibleMoves.length === 0) {
    return <p className="hint u-m0">This project is in a final state; nothing moves it.</p>;
  }
  return (
    <div className="stack">
      {visibleMoves.map((state) => {
        const label = state === 'won' ? 'Confirm & Start Project' : projectMoveLabel(state);
        return (
          <ActionButton
            key={state}
            action={moveProject.bind(null, projectId)}
            label={label}
            pendingLabel="Moving…"
            className="btn primary"
            {...(FINAL.has(state)
              ? {
                  confirm: {
                    title: state === 'lost' ? `Mark ${code} lost?` : `Close ${code}?`,
                    body: `${projectStateLabel(state)} is final: nothing moves ${code} out of it, and nothing on it can be raised or changed afterwards. Everything on it stays readable.`,
                  },
                }
              : {})}
          >
            <input type="hidden" name="state" value={state} />
          </ActionButton>
        );
      })}
    </div>
  );
}
