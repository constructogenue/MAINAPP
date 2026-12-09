'use client';

import { useRouter } from 'next/navigation';
import { useRef } from 'react';
import type { ChangeEvent, FormEvent, ReactNode } from 'react';
import { Icon, Toolbar } from '@cog/design-system';

/**
 * Person and About — the two facets `09-approvals-money.html` shows — and a search over the title, the description and
 * what a task is about (D-19), sent on Enter.
 *
 * A select that navigates on change, so the URL still carries the state: the
 * server component reads `?person=` and `?about=` from `searchParams` and
 * filters the (already-whole) list it already has, the same as a link would.
 * No client state survives a reload, because none is kept here — the two
 * `value`s are exactly the props the server passed in.
 */
export function TaskFilters({
  people,
  about,
  person,
  aboutValue,
  search,
}: {
  people: ReadonlyArray<readonly [string, string]>;
  about: ReadonlyArray<readonly [string, string]>;
  person?: string;
  aboutValue?: string;
  search?: string;
}): ReactNode {
  const router = useRouter();
  // what is in the search box now, sent or not: a Person or About change keeps it rather than the last search sent
  const box = useRef<HTMLInputElement>(null);
  const typed = (): string | undefined => box.current?.value ?? search;

  function navigate(next: {
    readonly person: string | undefined;
    readonly about: string | undefined;
    readonly q: string | undefined;
  }): void {
    const qs = new URLSearchParams();
    if (next.person !== undefined && next.person !== '') qs.set('person', next.person);
    if (next.about !== undefined && next.about !== '') qs.set('about', next.about);
    const q = (next.q ?? '').trim();
    if (q !== '') qs.set('q', q);
    const s = qs.toString();
    router.push(s.length === 0 ? '/tasks' : `/tasks?${s}`);
  }

  function submitSearch(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const field = event.currentTarget.elements.namedItem('q');
    navigate({ person, about: aboutValue, q: field instanceof HTMLInputElement ? field.value : undefined });
  }

  return (
    <Toolbar>
      <form className="search" role="search" onSubmit={submitSearch}>
        <Icon name="search" />
        <input
          ref={box}
          type="search"
          name="q"
          // the field shows what the page searched for, and a new search replaces it
          key={search ?? ''}
          defaultValue={search ?? ''}
          aria-label="Search tasks"
          placeholder="Title, details or what it is about"
        />
      </form>
      <div className="field">
        <label htmlFor="f-who">Person</label>
        <select
          id="f-who"
          name="person"
          value={person ?? ''}
          onChange={(event: ChangeEvent<HTMLSelectElement>) =>
            navigate({ person: event.target.value, about: aboutValue, q: typed() })
          }
        >
          <option value="">Choose…</option>
          {people.map(([id, email]) => (
            <option key={id} value={id}>
              {email}
            </option>
          ))}
        </select>
      </div>
      <div className="field">
        <label htmlFor="f-kind">About</label>
        <select
          id="f-kind"
          name="about"
          value={aboutValue ?? ''}
          onChange={(event: ChangeEvent<HTMLSelectElement>) =>
            navigate({ person, about: event.target.value, q: typed() })
          }
        >
          <option value="">Choose…</option>
          {about.map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </div>
      <Toolbar.Spacer />
      <span className="showing">Open first</span>
    </Toolbar>
  );
}
