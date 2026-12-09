import { useActionState, type ReactNode } from 'react';
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { NOT_SENT } from '@cog/contracts/constants';
import { ActionAnswers, ActionButton, Choice, ColumnControl, CrashState, Field, Form, IDLE, Picker, submitKeeping } from '../src/index.js';
import { asWords, failed, refused, spelled, succeeded, wholeOrNull, type ActionState } from '../src/action-state.js';

/**
 * What a person typed stays until it has been saved.
 *
 * React 19 resets an action form when its action settles, whatever it answered,
 * so a refusal wiped the form it was refusing (CF-CRM-09, CF-PO-12, CF-PRJ-13,
 * CF-PTL-12). And a `<select>` reads `defaultValue` only when it mounts, so after
 * a save it went on showing what it first opened on, and the next save sent that
 * back (CF-CRM-01, CF-MNY-03).
 */

const answering = (answer: ActionState) => vi.fn(async (_s: ActionState, _f: FormData): Promise<ActionState> => answer);

beforeAll(() => {
  // jsdom draws no top layer; the dialog's open state is all these need
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
    this.dispatchEvent(new Event('close'));
  };
});

/** The way to sign in again a refusal for an ended session gives: sign-in, in a new tab, so this page stays as it is. */
function expectSignInAgain(alert: HTMLElement): void {
  const links = alert.querySelectorAll('a');
  expect(links).toHaveLength(1);
  expect(links[0]?.getAttribute('href')).toBe('/sign-in');
  expect(links[0]?.getAttribute('target')).toBe('_blank');
  expect(links[0]?.getAttribute('rel')).toBe('noopener');
  expect(links[0]?.textContent).toBe('Sign in again in a new tab');
}

describe('a form and what was typed', () => {
  it('keeps every field through a refusal', async () => {
    const action = answering(failed('That code is taken.'));
    render(
      <Form action={action} submitLabel="Save">
        <Field name="code" label="Code" defaultValue="OLD" />
        <Choice name="kind" label="Kind" defaultValue="a" options={[['a', 'A'], ['b', 'B']]} />
      </Form>,
    );
    const code = screen.getByLabelText('Code') as HTMLInputElement;
    await userEvent.clear(code);
    await userEvent.type(code, 'TYPED');
    await userEvent.selectOptions(screen.getByLabelText('Kind'), 'b');

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');

    expect(code.value).toBe('TYPED');
    expect((screen.getByLabelText('Kind') as HTMLSelectElement).value).toBe('b');
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0]?.[1].get('code')).toBe('TYPED');
  });

  it('takes the version a refusal hands back, in place, and keeps the refusal and what was typed (CF-PRJ-26)', async () => {
    const action = answering({ ...failed('Someone changed this after the page was opened.'), fresh: { expectedVersion: '3' } });
    const { container } = render(
      <Form action={action} submitLabel="Save">
        <input type="hidden" name="expectedVersion" defaultValue="2" />
        <Field name="code" label="Code" defaultValue="OLD" />
      </Form>,
    );
    const code = screen.getByLabelText('Code') as HTMLInputElement;
    await userEvent.clear(code);
    await userEvent.type(code, 'TYPED');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByRole('alert');

    const version = container.querySelector('input[name="expectedVersion"]') as HTMLInputElement;
    await waitFor(() => expect(version.value).toBe('3'));
    expect(code.value).toBe('TYPED');
    // and the retry names the version handed back
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(2));
    expect(action.mock.calls[0]?.[1].get('expectedVersion')).toBe('2');
    expect(action.mock.calls[1]?.[1].get('expectedVersion')).toBe('3');
  });

  it('goes back to what the page says once it has saved', async () => {
    const action = answering(succeeded('Saved.'));
    render(
      <Form action={action} submitLabel="Save">
        <Field name="code" label="Code" />
      </Form>,
    );
    const code = screen.getByLabelText('Code') as HTMLInputElement;
    await userEvent.type(code, 'TYPED');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    await waitFor(() => expect(code.value).toBe(''));
  });

  it('goes back even with a control named reset, which takes `form.reset` for itself', async () => {
    render(
      <Form action={answering(succeeded('Saved.'))} submitLabel="Save">
        <Field name="code" label="Code" />
        <button type="submit" name="reset" value="1">
          Back to the default
        </button>
      </Form>,
    );
    const code = screen.getByLabelText('Code') as HTMLInputElement;
    await userEvent.type(code, 'TYPED');
    await userEvent.click(screen.getByRole('button', { name: 'Back to the default' }));
    await screen.findByText('Saved.');
    await waitFor(() => expect(code.value).toBe(''));
  });

  it('shows a select the value the page now says, and sends that next', async () => {
    const action = answering(IDLE);
    const page = (stage: string): ReactNode => (
      <Form action={action} submitLabel="Save">
        <Choice name="stage" label="Stage" defaultValue={stage} options={[['lead', 'New'], ['won', 'Won']]} />
      </Form>
    );
    const { rerender } = render(page('lead'));
    expect((screen.getByLabelText('Stage') as HTMLSelectElement).value).toBe('lead');

    rerender(page('won'));
    expect((screen.getByLabelText('Stage') as HTMLSelectElement).value).toBe('won');

    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
    expect(action.mock.calls[0]?.[1].get('stage')).toBe('won');
  });

  it('says which button was pressed, on a form with two', async () => {
    const one = vi.fn();
    const two = vi.fn();
    function TwoButtons(): ReactNode {
      const [, first] = useActionState(async (_s: null, form: FormData) => (one(form.get('which')), null), null);
      const [, second] = useActionState(async (_s: null, form: FormData) => (two(form.get('which')), null), null);
      return (
        <form
          onSubmit={(event) =>
            submitKeeping(event, (button) => (button?.getAttribute('value') === 'first' ? first : second))
          }
        >
          <button type="submit" name="which" value="first">
            First
          </button>
          <button type="submit" name="which" value="second">
            Second
          </button>
        </form>
      );
    }
    render(<TwoButtons />);
    await userEvent.click(screen.getByRole('button', { name: 'Second' }));
    await waitFor(() => expect(two).toHaveBeenCalledWith('second'));
    expect(one).not.toHaveBeenCalled();
  });
});

describe('a refusal the contract gave, before anything was sent', () => {
  const notSent = refused({
    kind: 'refused',
    error: {
      code: 'VALIDATION_FAILED',
      message: 'at most 32 characters',
      requestId: NOT_SENT,
      details: [
        { path: 'code', reason: 'at most 32 characters' },
        { path: 'code', reason: 'a second rule on the same field' },
        { path: 'notes', reason: 'at most 500 characters' },
      ],
    },
  });

  it('is named by the label the person can see, and marks each field', async () => {
    render(
      <Form action={answering(notSent)} submitLabel="Save">
        <Field name="code" label="Project code (optional)" />
        <Field name="notes" label="Notes" />
      </Form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('strong.t')?.textContent).toBe('Project code: at most 32 characters');
    expect(screen.getByLabelText('Project code (optional)').getAttribute('aria-invalid')).toBe('true');
    expect(screen.getByLabelText('Notes').getAttribute('aria-invalid')).toBe('true');
    // the first thing said about a field is what the field says
    expect(screen.getByText('at most 32 characters')).toBeTruthy();
  });

  it('is named in the words of its name, where the form has no such field', async () => {
    render(
      <Form action={answering(refused({ kind: 'refused', error: { code: 'VALIDATION_FAILED', message: 'at most 100', requestId: NOT_SENT, details: [{ path: 'lines.0.gstRate', reason: 'at most 100' }] } }))} submitLabel="Save">
        <Field name="other" label="Other" />
      </Form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).querySelector('strong.t')?.textContent).toBe('Line 1 GST rate: at most 100');
  });
});

describe('refused', () => {
  it('says a value the server refused by the field it names, and marks it: the person corrects it (CF-PRJ-18)', () => {
    // it said "Some of the submitted values are not valid. (VALIDATION_FAILED, request r1)", which names nothing
    expect(
      refused({
        kind: 'refused',
        error: { code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.', requestId: 'r1', details: [{ path: 'gstin', reason: 'not a valid GSTIN' }] },
      }),
    ).toEqual({
      error: 'GSTIN: not a valid GSTIN',
      ok: null,
      errors: { gstin: 'not a valid GSTIN' },
      names: 'gstin',
    });
  });

  it('says a money field by the name it is typed under: a refusal of budgetMaxPaise is the budgetMax field', () => {
    expect(
      refused({
        kind: 'refused',
        error: { code: 'VALIDATION_FAILED', message: 'Some of the submitted values are not valid.', requestId: 'r1', details: [{ path: 'budgetMaxPaise', reason: 'cannot be negative' }] },
      }),
    ).toEqual({ error: 'Budget max cannot be negative', ok: null, errors: { budgetMax: 'cannot be negative' }, names: 'budgetMax' });
  });

  it('keeps the server sentence and its request id for a refusal that is not of a value', () => {
    expect(
      refused({ kind: 'refused', error: { code: 'FORBIDDEN', message: 'Not yours.', requestId: 'r3', details: [{ path: 'id', reason: 'not yours' }] } }),
    ).toEqual({ error: 'Not yours. (FORBIDDEN, request r3)', ok: null, errors: { id: 'not yours' } });
  });

  it('says a clash the server wrote a sentence for as that sentence alone, on its field, with no request id (CF-PRJ-18)', () => {
    expect(
      refused({
        kind: 'refused',
        error: { code: 'CONFLICT', message: 'Item number E-01 is already used on this schedule.', requestId: 'r9', details: [{ path: 'itemNo', reason: 'already used' }] },
      }),
    ).toEqual({ error: 'Item number E-01 is already used on this schedule.', ok: null, errors: { itemNo: 'already used' } });
  });

  it('gives a refusal for an ended session a way to sign in again (CF-RG-74)', () => {
    for (const code of ['AUTH_REQUIRED', 'AUTH_INVALID', 'AUTH_EXPIRED'] as const) {
      const answer = refused({ kind: 'refused', error: { code, message: 'No session.', requestId: 'r4' } });
      expect(answer.error).toBe(`Your session has ended. Sign in again. (${code}, request r4)`);
      // in a new tab: this page, and what was typed on it, stay to be sent again once signed in (N-12)
      expect(answer.link).toEqual({ href: '/sign-in', label: 'Sign in again in a new tab', newTab: true });
    }
    // any other refusal carries no link
    expect(refused({ kind: 'refused', error: { code: 'FORBIDDEN', message: 'Not yours.', requestId: 'r5' } }).link).toBeUndefined();
  });

  it('draws that link beside the refusal on the form that was refused', async () => {
    render(
      <Form action={answering(refused({ kind: 'refused', error: { code: 'AUTH_EXPIRED', message: 'No session.', requestId: 'r6' } }))} submitLabel="Save">
        <Field name="note" label="Note" />
      </Form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expectSignInAgain(alert);
  });

  it('draws it on a one-button action too, a project stage move among them', async () => {
    render(<ActionButton action={answering(refused({ kind: 'refused', error: { code: 'AUTH_REQUIRED', message: 'No session.', requestId: 'r7' } }))} label="Start on site" pendingLabel="Moving…" />);
    await userEvent.click(screen.getByRole('button', { name: 'Start on site' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Your session has ended. Sign in again. (AUTH_REQUIRED, request r7)Nothing changed. Sign in again in a new tab.');
    expectSignInAgain(alert);
  });

  it('draws it at the top of the page when the control is gone: an icon button, which says everything there', async () => {
    render(
      <>
        <ActionAnswers place="/" />
        <ActionButton
          action={answering(refused({ kind: 'refused', error: { code: 'AUTH_EXPIRED', message: 'No session.', requestId: 'r8' } }))}
          label="Remove this view"
          pendingLabel="Removing…"
          icon={<span>×</span>}
        />
      </>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Remove this view' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Your session has ended. Sign in again. (AUTH_EXPIRED, request r8)Nothing changed. Sign in again in a new tab.');
    expectSignInAgain(alert);
  });

  it('says a refusal with no fields in its own words', () => {
    expect(refused({ kind: 'refused', error: { code: 'CONFLICT', message: 'Taken.', requestId: 'r2' } })).toEqual({
      error: 'Taken. (CONFLICT, request r2)',
      ok: null,
    });
    expect(refused({ kind: 'unreachable' })).toEqual({ error: 'The API is not reachable. Nothing was saved.', ok: null });
  });

  it('spells a field and a reason as a sentence', () => {
    expect(spelled('Code', 'at most 32 characters')).toBe('Code: at most 32 characters');
    expect(spelled('Project code', 'is required')).toBe('Project code is required');
    expect(spelled('Contract value', 'cannot be negative')).toBe('Contract value cannot be negative');
    expect(spelled('Phone', 'has 7 to 15 digits')).toBe('Phone has 7 to 15 digits');
    expect(asWords('clientName')).toBe('Client name');
    expect(asWords('lines.11.unitRate')).toBe('Line 12 unit rate');
  });
});

describe('wholeOrNull', () => {
  it('is the number, or null for what is not a whole number, where the parser throws', () => {
    expect(wholeOrNull('12')).toBe(12);
    expect(wholeOrNull('1e3')).toBeNull();
    expect(wholeOrNull('1.5')).toBeNull();
    expect(wholeOrNull('abc')).toBeNull();
  });
});

describe('a button that does one thing to one record', () => {
  it('says why it was refused, and stays', async () => {
    render(<ActionButton action={answering(failed('It has become a project.'))} label="Delete" pendingLabel="Deleting…" />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('It has become a project.');
    expect(alert.textContent).toContain('Nothing changed.');
  });

  it('cannot be pressed twice while it is working', async () => {
    let finish: (state: ActionState) => void = () => undefined;
    const action = vi.fn(() => new Promise<ActionState>((resolve) => { finish = resolve; }));
    render(<ActionButton action={action} label="Check in" pendingLabel="Checking in…" />);
    await userEvent.click(screen.getByRole('button', { name: 'Check in' }));
    const pending = await screen.findByRole('button', { name: 'Checking in…' });
    expect((pending as HTMLButtonElement).disabled).toBe(true);
    finish(succeeded('Checked in.'));
    await screen.findByText('Checked in.');
    expect(action).toHaveBeenCalledTimes(1);
  });

  it('asks first when asked to, naming the record, and Cancel does nothing', async () => {
    const action = answering(succeeded('Deleted.'));
    render(<ActionButton action={action} label="Delete" pendingLabel="Deleting…" confirm={{ title: 'Delete Ceilings 1?' }} />);
    // drawn only while it asks: a table of a hundred lines holds no hidden buttons
    expect(screen.queryByText('Delete Ceilings 1?')).toBeNull();

    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByText('Delete Ceilings 1?').closest('dialog') as HTMLDialogElement;
    expect(dialog.getAttribute('role')).toBe('alertdialog');
    expect(dialog.hasAttribute('open')).toBe(true);
    expect(action).not.toHaveBeenCalled();

    await userEvent.click(screen.getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText('Delete Ceilings 1?')).toBeNull());
    expect(action).not.toHaveBeenCalled();

    // and it can be asked again
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(screen.getByText('Delete Ceilings 1?').closest('dialog')?.hasAttribute('open')).toBe(true);
  });

  it('does it once when confirmed', async () => {
    const action = answering(succeeded('Deleted.'));
    render(<ActionButton action={action} label="Delete" pendingLabel="Deleting…" confirm={{ title: 'Delete Ceilings 1?' }} />);
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    const dialog = screen.getByText('Delete Ceilings 1?').closest('dialog') as HTMLDialogElement;
    await userEvent.click(dialog.querySelector('button[type="submit"]') as HTMLButtonElement);
    await screen.findByText('Deleted.');
    expect(action).toHaveBeenCalledTimes(1);
  });
});

describe('a refusal whose button the redrawn page no longer offers', () => {
  function Page({ place, drawn, action }: { place: string; drawn: boolean; action: (s: ActionState, f: FormData) => Promise<ActionState> }): ReactNode {
    return (
      <>
        <ActionAnswers place={place} />
        {drawn ? <ActionButton action={action} label="Retire" pendingLabel="Retiring…" /> : null}
      </>
    );
  }

  async function strand(): Promise<ReturnType<typeof render>> {
    let answer: (state: ActionState) => void = () => undefined;
    const action = () => new Promise<ActionState>((resolve) => { answer = resolve; });
    const view = render(<Page place="/" drawn action={action} />);
    await userEvent.click(screen.getByRole('button', { name: 'Retire' }));
    await act(async () => {
      answer(failed('No such active location.'));
      await Promise.resolve();
      // the answer and the page it redraws, landing together
      view.rerender(<Page place="/" drawn={false} action={action} />);
    });
    return view;
  }

  it('keeps its way on: a form gone with the redraw leaves the sign-in link at the top of the page (N-12)', async () => {
    let answer: (state: ActionState) => void = () => undefined;
    const action = () => new Promise<ActionState>((resolve) => { answer = resolve; });
    const FormPage = ({ drawn }: { drawn: boolean }): ReactNode => (
      <>
        <ActionAnswers place="/" />
        {drawn ? (
          <Form action={action} submitLabel="Save">
            <Field name="note" label="Note" />
          </Form>
        ) : null}
      </>
    );
    const view = render(<FormPage drawn />);
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await act(async () => {
      answer(refused({ kind: 'refused', error: { code: 'AUTH_EXPIRED', message: 'No session.', requestId: 'r9' } }));
      await Promise.resolve();
      view.rerender(<FormPage drawn={false} />);
    });
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toBe('Your session has ended. Sign in again. (AUTH_EXPIRED, request r9)Nothing changed. Sign in again in a new tab.');
    expectSignInAgain(alert);
    view.unmount();
  });

  it('is said on the page, though the button is gone', async () => {
    const view = await strand();
    expect((await screen.findByRole('alert')).textContent).toContain('No such active location.');
    view.unmount();
  });

  it('is not said on the next page, and not again on coming back', async () => {
    const action = answering(IDLE);
    const view = await strand();
    await screen.findByRole('alert');
    view.rerender(<Page place="/next" drawn={false} action={action} />);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    view.rerender(<Page place="/" drawn={false} action={action} />);
    expect(screen.queryByRole('alert')).toBeNull();
    view.unmount();
  });

  it('is not said to the next login: a shell that mounts starts with none', async () => {
    const view = await strand();
    await screen.findByRole('alert');
    // sign-out: the shell goes, the module stays
    view.unmount();
    render(<ActionAnswers place="/" />);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('follows no one when a page they were refused on is simply left', async () => {
    let answer: (state: ActionState) => void = () => undefined;
    const action = () => new Promise<ActionState>((resolve) => { answer = resolve; });
    const view = render(<Page place="/" drawn action={action} />);
    await userEvent.click(screen.getByRole('button', { name: 'Retire' }));
    answer(failed('Said beside the button.'));
    await screen.findByText('Said beside the button.');
    view.rerender(<Page place="/next" drawn={false} action={action} />);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    view.unmount();
  });

  it('keeps its keys and clicks to itself, inside a row that opens on a click', async () => {
    const opened = vi.fn();
    render(
      <div onClick={opened} onKeyDown={opened}>
        <ActionButton action={answering(IDLE)} label="Delete" pendingLabel="Deleting…" confirm={{ title: 'Delete it?' }} />
      </div>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Delete' }));
    opened.mockClear();
    await userEvent.click(screen.getByText('Delete it?'));
    await userEvent.keyboard('{Enter}');
    expect(opened).not.toHaveBeenCalled();
  });
});

describe('the column control', () => {
  const COLUMNS = [{ key: 'stage', label: 'Stage', locked: false }, { key: 'owner', label: 'Owner', locked: false }];

  it('says it was refused, and keeps what was ticked', async () => {
    const { container } = render(<ColumnControl columns={COLUMNS} chosen={null} action={answering(failed('The API is not reachable. Nothing was saved.'))} listKey="leads" />);
    (container.querySelector('details') as HTMLDetailsElement).open = true;
    const owner = container.querySelector('input[value="owner"]') as HTMLInputElement;
    await userEvent.click(owner);
    await userEvent.click(screen.getByRole('button', { name: 'Apply' }));
    expect((await screen.findByRole('alert')).textContent).toContain('The API is not reachable. Nothing was saved.');
    expect(owner.checked).toBe(false);
  });

  it('sends one write for a double click: every control waits while it runs', async () => {
    let finish: (state: ActionState) => void = () => undefined;
    const action = vi.fn(() => new Promise<ActionState>((resolve) => { finish = resolve; }));
    const { container } = render(<ColumnControl columns={COLUMNS} chosen={null} action={action} listKey="leads" />);
    (container.querySelector('details') as HTMLDetailsElement).open = true;
    await userEvent.dblClick(screen.getByRole('button', { name: 'Apply' }));
    expect(container.querySelector('fieldset')?.disabled).toBe(true);
    expect(action).toHaveBeenCalledTimes(1);
    finish(IDLE);
    await waitFor(() => expect(container.querySelector('fieldset')?.disabled).toBe(false));
  });
});

describe('a button that is only an icon', () => {
  it('says its refusal at the top of the page, as it has no room beside it, with the choice unmoved', async () => {
    render(
      <>
        <ActionAnswers place="/" />
        <table>
          <tbody>
            <tr>
              <td>
                <ActionButton action={answering(failed('The API is not reachable. Nothing was saved.'))} label="Star it" pendingLabel="Saving…" icon={<i />} pressed={false} />
              </td>
            </tr>
          </tbody>
        </table>
      </>,
    );
    const star = screen.getByRole('button', { name: 'Star it' });
    await userEvent.click(star);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The API is not reachable. Nothing was saved.');
    expect(alert.closest('td')).toBeNull();
    expect(star.getAttribute('aria-pressed')).toBe('false');
  });
});

describe('a picker in a form that saved', () => {
  it('goes back with the form: the old choice does not come back on the next render', async () => {
    render(
      <Form action={answering(succeeded('Saved.'))} submitLabel="Save">
        <Picker name="vendorId" label="Vendor" options={[{ id: 'v1', name: 'Kaveri' }, { id: 'v2', name: 'Nilgiri' }]} />
      </Form>,
    );
    const select = document.querySelector('select[name="vendorId"]') as HTMLSelectElement;
    await userEvent.selectOptions(select, 'v2');
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    await screen.findByText('Saved.');
    await waitFor(() => expect(select.value).toBe(''));
    await userEvent.type(screen.getByRole('searchbox'), 'k');
    expect(select.value).toBe('');
  });
});

describe('a refusal that names a nested field', () => {
  it("does not mark a field that only shares its last word: a stage's name is not the chain's", async () => {
    const answer = refused({
      kind: 'refused',
      error: { code: 'VALIDATION_FAILED', message: 'at most 80 characters', requestId: NOT_SENT, details: [{ path: 'stages.0.name', reason: 'at most 80 characters' }] },
    });
    render(
      <Form action={answering(answer)} submitLabel="Save">
        <Field name="name" label="Chain name" />
      </Form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    const alert = await screen.findByRole('alert');
    expect(alert.querySelector('strong.t')?.textContent).toBe('Stage 1 name: at most 80 characters');
    expect(screen.getByLabelText('Chain name').getAttribute('aria-invalid')).toBeNull();
    // and says nothing is marked below, as nothing is
    expect(alert.textContent).not.toContain('marked below');
  });

  it('says nothing is marked when what it names is a hidden field', async () => {
    const answer = failed('That could not be read.', { expectedVersion: 'is required' });
    render(
      <Form action={answering(answer)} submitLabel="Save">
        <input type="hidden" name="expectedVersion" value="1" />
        <Field name="other" label="Other" />
      </Form>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect((await screen.findByRole('alert')).textContent).not.toContain('marked below');
  });

  it("says a repeated record's word in the singular", () => {
    expect(asWords('entries.0.hours')).toBe('Entry 1 hours');
    expect(asWords('stages.2.name')).toBe('Stage 3 name');
  });

  it('marks it for a form that sends one nested record, told so', () => {
    expect(
      refused({ kind: 'refused', error: { code: 'VALIDATION_FAILED', message: 'x', requestId: NOT_SENT, details: [{ path: 'items.0.uom', reason: 'at most 24 characters' }] } }, 'items.0.'),
    ).toMatchObject({ errors: { uom: 'at most 24 characters' }, names: 'uom' });
  });
});

describe("the app's own error page", () => {
  it('says what happened, offers another try and a way back, and the reference', async () => {
    const reset = vi.fn();
    render(<CrashState digest="81391743" reset={reset} home={{ href: '/', label: 'Go to Today' }} />);
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Something went wrong on our side');
    expect(screen.getByRole('link', { name: 'Go to Today' }).getAttribute('href')).toBe('/');
    expect(screen.getByText('Reference 81391743')).toBeTruthy();
    await userEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(reset).toHaveBeenCalledTimes(1);
  });
});
