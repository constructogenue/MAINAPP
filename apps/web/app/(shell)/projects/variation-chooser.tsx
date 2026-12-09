'use client';

import { useRouter } from 'next/navigation';
import { useState, type FormEvent, type ReactNode } from 'react';

/**
 * Which project a variation is on, for the top bar's "New variation" at the firm level, where no project is chosen
 * (CF-CRM-13). A variation belongs to a project; its form is that project's, so this goes there.
 */
export function VariationChooser({ projects }: { projects: ReadonlyArray<readonly [string, string]> }): ReactNode {
  const router = useRouter();
  const [chosen, setChosen] = useState('');
  const go = (event: FormEvent): void => {
    event.preventDefault();
    if (chosen !== '') router.push(`/projects/${chosen}/change-orders?new=1#raise`);
  };
  return (
    <form onSubmit={go}>
      <div className="field">
        <label htmlFor="variation-project-select">Project</label>
        <select id="variation-project-select" required value={chosen} onChange={(e) => setChosen(e.target.value)}>
          <option value="">Choose…</option>
          {projects.map(([id, label]) => (
            <option key={id} value={id}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <div className="actions">
        <button type="submit" className="btn primary">
          Open the variation form
        </button>
      </div>
    </form>
  );
}
