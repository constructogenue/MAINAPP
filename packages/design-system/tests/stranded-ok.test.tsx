import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { ActionAnswers, Form } from '../src/index.js';
import { IDLE, failed, succeeded, type ActionState } from '../src/action-state.js';

/**
 * A save whose form the redrawn page no longer offers is still said (CF-RG-23, CF-RG-06): "Handed over", "Added 10
 * rates", "Sent to the client" were written into the form's own state, and the form unmounts with the state it changed.
 */

function Page({ place, drawn, action }: { place: string; drawn: boolean; action: (s: ActionState, f: FormData) => Promise<ActionState> }): ReactNode {
  return (
    <>
      <ActionAnswers place={place} />
      {drawn ? <Form action={action} submitLabel="Hand it over"><p>Hands the lead over.</p></Form> : null}
    </>
  );
}

async function save(): Promise<ReturnType<typeof render>> {
  let answer: (state: ActionState) => void = () => undefined;
  const action = () => new Promise<ActionState>((resolve) => { answer = resolve; });
  const view = render(<Page place="/" drawn action={action} />);
  await userEvent.click(screen.getByRole('button', { name: 'Hand it over' }));
  await act(async () => {
    answer(succeeded('Handed over. The project exists.'));
    await Promise.resolve();
    // the answer and the page it redraws, landing together: the form is not there to draw it
    view.rerender(<Page place="/" drawn={false} action={action} />);
  });
  return view;
}

describe('a save whose form has gone', () => {
  it('is said at the top of the page', async () => {
    const view = await save();
    expect(await screen.findByText('Handed over. The project exists.')).toBeTruthy();
    view.unmount();
  });

  it('is not said on the next page', async () => {
    const view = await save();
    await screen.findByText('Handed over. The project exists.');
    view.rerender(<Page place="/leads" drawn={false} action={vi.fn(async () => IDLE)} />);
    await waitFor(() => expect(screen.queryByText('Handed over. The project exists.')).toBeNull());
    view.unmount();
  });

  it('is said once when the form is still there to say it', async () => {
    const view = render(<Page place="/" drawn action={async () => succeeded('Saved.')} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hand it over' }));
    await screen.findByText('Saved.');
    view.rerender(<Page place="/" drawn={false} action={async () => succeeded('Saved.')} />);
    // the form drew it, so the page does not say it again when the form goes
    expect(screen.queryAllByText('Saved.')).toHaveLength(0);
    view.unmount();
  });
});

describe('a refusal whose form has gone', () => {
  it('is said at the top of the page, with nothing changed: the reread page no longer offers the form it came from', async () => {
    let answer: (state: ActionState) => void = () => undefined;
    const action = () => new Promise<ActionState>((resolve) => { answer = resolve; });
    const view = render(<Page place="/" drawn action={action} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hand it over' }));
    await act(async () => {
      answer(failed('This item was changed after this page was opened. Reload it, then make your change.'));
      await Promise.resolve();
      view.rerender(<Page place="/" drawn={false} action={action} />);
    });
    expect(await screen.findByText('This item was changed after this page was opened. Reload it, then make your change.')).toBeTruthy();
    expect(screen.getByText('Nothing changed.')).toBeTruthy();
    view.unmount();
  });

  it('is not said at the top while its form is there to say it', async () => {
    const view = render(<Page place="/" drawn action={async () => failed('Refused here.')} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hand it over' }));
    await screen.findByText('Refused here.');
    expect(screen.queryAllByText('Refused here.')).toHaveLength(1);
    view.unmount();
  });
});
