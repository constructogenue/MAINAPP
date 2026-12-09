'use client';

import { useState, type ReactNode } from 'react';
import { CLIENT_DECISIONS_BY_KIND } from '@cog/contracts/constants';
import { Choice, Field, Form, Notes, todayInIndia } from '@cog/design-system';
import { recordDecision } from './actions';

/**
 * Record a decision that arrived somewhere other than this system.
 *
 * The subject comes from the list of things actually waiting, not a free-text
 * id: recording a decision against something nobody was waiting for is a
 * mistake with no useful reading.
 *
 * **The date is when they SAID it**, not when it was typed. A decision taken on
 * Friday and recorded on Monday belongs on Friday, and the difference is what
 * somebody counts when they ask how long the client takes.
 *
 * **What they can have said depends on what it was about:** a selection cannot want a design revision, and offering it
 * only earned a refusal (CF-PRJ-02). The list is the one the server holds them to.
 */
const DECISION_LABELS: Readonly<Record<string, string>> = {
  approved: 'Approved',
  revision_requested: 'Wants a revision (design)',
  alternative_requested: 'Wants an alternative (selection)',
  rejected: 'Rejected',
};

export function ExternalDecisionForm({
  projectId,
  items,
}: {
  projectId: string;
  items: readonly { kind: string; id: string; title: string }[];
}): ReactNode {
  const [subject, setSubject] = useState<string>(items[0] === undefined ? '' : `${items[0].kind}:${items[0].id}`);
  const kind = subject.split(':')[0] as keyof typeof CLIENT_DECISIONS_BY_KIND;
  const decisions = CLIENT_DECISIONS_BY_KIND[kind] ?? [];

  if (items.length === 0) {
    return (
      <p className="muted">
        Nothing is waiting on the client, so there is nothing to record a decision about.
      </p>
    );
  }

  // India's day, not the UTC day (CF-PRJ-27)
  const today = todayInIndia();

  return (
    <Form action={recordDecision} submitLabel="Record it" pendingLabel="Recording…">
      <input type="hidden" name="projectId" value={projectId} />
      <Choice
        name="subject"
        label="What they decided about"
        required
        options={items.map((i) => [`${i.kind}:${i.id}`, i.title] as const)}
        onChange={setSubject}
      />
      <div className="row">
        <Choice
          name="channel"
          label="How it came in"
          required
          defaultValue="whatsapp"
          options={[
            ['whatsapp', 'WhatsApp'],
            ['meeting', 'In a meeting'],
            ['phone', 'On the phone'],
            ['email', 'Email'],
            ['letter', 'Letter'],
          ]}
        />
        <Choice
          key={kind}
          name="decision"
          label="What they said"
          required
          defaultValue="approved"
          options={decisions.map((d) => [d, DECISION_LABELS[d] ?? d] as const)}
        />
        <Field name="saidBy" label="Who said it" placeholder="Their name" />
        <Field
          name="decidedOn"
          label="When they said it"
          type="date"
          required
          defaultValue={today}
          hint="The day they said it, not the day it was typed."
        />
      </div>
      <Notes name="note" label="What exactly was said" />
    </Form>
  );
}
