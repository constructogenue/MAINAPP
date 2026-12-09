'use client';

import { useState, type ReactNode } from 'react';
import { ActionButton, Choice, Field, Form, Icon, MoneyField, Notes, type ActionState } from '@cog/design-system';
import { issueBrief, addStatement, removeBriefRoom, removeBriefStatement, renameBriefRoom, saveBrief, saveRoom } from './actions';

/**
 * Write the brief.
 *
 * When the current version is frozen the submit label says what will happen —
 * a new version — rather than "Save". A control that does something other than
 * what its label says is the one people press by accident, and here the accident
 * is a scope somebody thought they were editing.
 */
export function BriefForm({
  projectId,
  engagementType = '',
  scopeSummary = '',
  budgetMin = '',
  budgetMax = '',
  targetStartDate = null,
  targetCompletionDate = null,
  approvalAuthority = '',
  frozen = false,
  read = { briefId: null, editVersion: 0 },
}: {
  projectId: string;
  /** The brief this page read, which the save names; none and 0 for a first brief (CF-RG-86). */
  read?: { briefId: string | null; editVersion: number };
  engagementType?: string;
  scopeSummary?: string;
  /** RUPEES, already formatted for an input. Never a `PaiseWire`. */
  budgetMin?: string;
  budgetMax?: string;
  targetStartDate?: string | null;
  targetCompletionDate?: string | null;
  approvalAuthority?: string;
  frozen?: boolean;
}): ReactNode {
  return (
    <Form
      action={saveBrief}
      submitLabel={frozen ? 'Save as the next version' : 'Save the brief'}
      pendingLabel="Saving…"
    >
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="expectedBriefId" defaultValue={read.briefId ?? ''} />
      <input type="hidden" name="expectedEditVersion" defaultValue={String(read.editVersion)} />
      <div className="row">
        <Field
          name="engagementType"
          label="Engagement"
          defaultValue={engagementType}
          hint="Turnkey, design only, fit-out only — however this one is being run."
        />
        <Field
          name="approvalAuthority"
          label="Who signs off on the client side"
          defaultValue={approvalAuthority}
        />
      </div>
      <Notes name="scopeSummary" label="The scope, in the client's words" defaultValue={scopeSummary} />
      <div className="row">
        <MoneyField
          name="budgetMin"
          label="Budget from"
          defaultValue={budgetMin}
          hint="Leave empty if it has not been discussed. Empty is not zero."
        />
        <MoneyField name="budgetMax" label="Budget to" defaultValue={budgetMax} />
        <Field name="targetStartDate" label="Target start" type="date" defaultValue={targetStartDate ?? ''} />
        <Field
          name="targetCompletionDate"
          label="Target completion"
          type="date"
          defaultValue={targetCompletionDate ?? ''}
        />
      </div>
    </Form>
  );
}

/**
 * Issue a draft to the client.
 *
 * **Only the client acknowledges it**, from their portal's Design tab (RPT-D-27): a staff click recording "the client said
 * yes" stored the staff member as the client. Once issued, a version is frozen, and changing the scope makes the next
 * version, which is what the save form does.
 */
export function IssueBriefForm({
  briefId,
  projectId,
}: {
  briefId: string;
  projectId: string;
}): ReactNode {
  return (
    <Form action={issueBrief} submitLabel="Record it" pendingLabel="Recording…">
      <input type="hidden" name="briefId" value={briefId} />
      <input type="hidden" name="projectId" value={projectId} />
      <input type="hidden" name="status" value="issued" />
      <p className="hint u-m0">
        Recording it issues this version to the client and freezes it. Changing the scope after
        that creates the next one. The client acknowledges it from their portal.
      </p>
    </Form>
  );
}

export function BriefRoomForm({
  briefId,
  projectId,
}: {
  briefId: string;
  projectId: string;
}): ReactNode {
  return (
    <Form action={saveRoom} submitLabel="Save this room" pendingLabel="Saving…">
      <input type="hidden" name="briefId" value={briefId} />
      <input type="hidden" name="projectId" value={projectId} />
      <div className="row">
        <Field name="roomName" label="Room" required placeholder="Boardroom" />
        <Field
          name="areaSqft"
          label="Area (sq ft)"
          type="number"
          hint="Whole square feet. Nothing in a brief needs a fraction of one."
        />
        <Field name="headcount" label="People" type="number" />
        <Field name="purpose" label="What it is for" />
      </div>
      <Field name="requirements" label="What it needs" hint="In the client's words, not a spec." />
    </Form>
  );
}

export function BriefStatementForm({
  briefId,
  projectId,
}: {
  briefId: string;
  projectId: string;
}): ReactNode {
  return (
    <Form action={addStatement} submitLabel="Add it" pendingLabel="Adding…">
      <input type="hidden" name="briefId" value={briefId} />
      <input type="hidden" name="projectId" value={projectId} />
      <div className="row">
        <Choice
          name="kind"
          label="Kind"
          required
          defaultValue="assumption"
          options={[
            ['decision_maker', 'Who decides'],
            ['client_supplied', 'The client supplies'],
            ['assumption', 'Assumed'],
            ['exclusion', 'Excluded'],
          ]}
        />
        <Field name="body" label="In one line" required placeholder="Power shutdowns are the client's" />
      </div>
    </Form>
  );
}

/**
 * A room's own controls (CF-PRJ-25): Remove takes it away; Rename opens a field for its name and corrects it in place, since
 * saving the right name as a room would make a second one beside the mistyped one.
 */
export function BriefRoomControls({
  projectId,
  briefId,
  roomId,
  roomName,
}: {
  projectId: string;
  briefId: string;
  roomId: string;
  roomName: string;
}): ReactNode {
  const [renaming, setRenaming] = useState(false);
  // the field closes once the name is saved: what it said stays on the page (the kit says a form's answer that has gone)
  const rename = async (previous: ActionState, data: FormData): Promise<ActionState> => {
    const answer = await renameBriefRoom(previous, data);
    if (answer.error === null) setRenaming(false);
    return answer;
  };
  return (
    <div className="row">
      {renaming ? (
        <>
          <Form action={rename} submitLabel="Save the name" pendingLabel="Saving…" idScope={`rename-${roomId}`}>
            <input type="hidden" name="projectId" value={projectId} />
            <input type="hidden" name="briefId" value={briefId} />
            <input type="hidden" name="roomId" value={roomId} />
            <Field name="roomName" label="Name" required defaultValue={roomName} />
          </Form>
          <button type="button" className="btn ghost sm" onClick={() => setRenaming(false)}>
            Cancel
          </button>
        </>
      ) : (
        <button type="button" className="btn sm" onClick={() => setRenaming(true)}>
          Rename
        </button>
      )}
      <ActionButton action={removeBriefRoom.bind(null, projectId, briefId, roomId)} label="Remove" pendingLabel="Removing…" />
    </div>
  );
}

/** A statement's Remove, as an icon so the statement's own words stay as they were (CF-PRJ-25). */
export function RemoveStatementButton({ projectId, briefId, statementId }: { projectId: string; briefId: string; statementId: string }): ReactNode {
  return (
    <ActionButton
      action={removeBriefStatement.bind(null, projectId, briefId, statementId)}
      label="Remove"
      pendingLabel="Removing…"
      className="btn ghost sm"
      icon={<Icon name="x" size="sm" />}
    />
  );
}
