'use client';

import type { ReactNode } from 'react';
import { ActionButton, Choice, Field, Form } from '@cog/design-system';
import { checkInReceipt, createStockItem, issueStock, receiveStock, transferStock } from './actions';

type Options = ReadonlyArray<readonly [string, string]>;

export function NewStockItemForm(): ReactNode {
  return (
    <Form action={createStockItem} submitLabel="Define item" pendingLabel="Defining…">
      <div className="row">
        <Field name="name" label="Item name" required />
        <Field name="category" label="Category" />
        <Field name="uom" label="Unit" required placeholder="nos" />
        <Field
          name="reorderWhole"
          label="Reorder level"
          hint="Whole units. Below this the balance is flagged."
        />
      </div>
    </Form>
  );
}

export function ReceiveForm({
  items,
  lines,
  linesCutShort,
  onProject,
  warehouses,
  defaultWarehouse,
}: {
  items: Options;
  /** The approved order lines with something left to receive: a receipt names the line it delivers (J-05). */
  lines: Options;
  /** More lines wait than are listed (`receivableLineListResponse.cutShort`): the choice says so. */
  linesCutShort?: boolean;
  /** Drawn on a project's own Stock tab, where pointing to that tab would point here. */
  onProject?: boolean;
  warehouses: Options;
  /** On a project's stock page, the project's store. */
  defaultWarehouse?: string;
}): ReactNode {
  return (
    <Form action={receiveStock} submitLabel="Record receipt" pendingLabel="Recording…">
      <div className="row">
        <Choice
          name="purchaseOrderLineId"
          label="Order line"
          required
          options={lines}
          {...(linesCutShort === true
            ? { hint: onProject === true ? 'The newest 500 lines are listed.' : "The newest 500 lines are listed. A project's own Stock tab lists its own orders' lines." }
            : {})}
        />
        <Choice name="stockItemId" label="Item" required options={items} />
        <Choice
          name="warehouse"
          label="Warehouse"
          required
          options={warehouses}
          {...(defaultWarehouse === undefined ? {} : { defaultValue: defaultWarehouse })}
        />
        <Field name="quantity" label="Quantity" required placeholder="1" />
        <Field name="reference" label="Reference" hint="A delivery note, an order number." />
      </div>
      <Choice
        name="checkedIn"
        label="Counted into the store?"
        defaultValue="yes"
        options={[
          ['yes', 'Yes — counted in as it arrived'],
          ['no', 'Not yet — it is at the gate, count it in later'],
        ]}
        hint="A delivery left at the gate is recorded but stays out of the balance until someone counts it in, so nothing is issued against goods nobody has checked."
      />
    </Form>
  );
}

/** The storekeeper's count, one receipt at a time. */
export function CheckInButton({ movementId }: { movementId: string }): ReactNode {
  return (
    <ActionButton action={checkInReceipt.bind(null, movementId)} label="Check in" pendingLabel="Checking in…" />
  );
}

export function IssueForm({
  items,
  warehouses,
  defaultItem,
  defaultStore,
}: {
  items: Options;
  warehouses: Options;
  /** The stock item the row's Issue link chose. */
  defaultItem?: string;
  /** The warehouse the row's Issue link chose. */
  defaultStore?: string;
}): ReactNode {
  return (
    <Form action={issueStock} submitLabel="Record issue" pendingLabel="Recording…">
      <div className="row">
        <Choice
          name="stockItemId"
          label="Item"
          required
          options={items}
          {...(defaultItem === undefined ? {} : { defaultValue: defaultItem })}
        />
        <Choice
          name="warehouse"
          label="Warehouse"
          required
          options={warehouses}
          {...(defaultStore === undefined ? {} : { defaultValue: defaultStore })}
        />
        <Field name="quantity" label="Quantity" required placeholder="1" />
        <Field name="reference" label="Reference" />
      </div>
      <p className="hint u-m0">
        Refused if it would take the balance below zero. The balance is the sum of the ledger, so
        there is no stored number to go negative behind its back.
      </p>
    </Form>
  );
}

export function TransferForm({
  items,
  fromWarehouses,
  toWarehouses,
}: {
  items: Options;
  fromWarehouses: Options;
  toWarehouses: Options;
}): ReactNode {
  return (
    <Form action={transferStock} submitLabel="Transfer" pendingLabel="Transferring…">
      <div className="row">
        <Choice name="stockItemId" label="Item" required options={items} />
        <Choice name="fromWarehouse" label="From" required options={fromWarehouses} />
        <Choice name="toWarehouse" label="To" required options={toWarehouses} />
        <Field name="quantity" label="Quantity" required placeholder="1" />
      </div>
      <Field name="reference" label="Reference" />
      <p className="hint u-m0">
        Two movements sharing one id, which must sum to zero, in one transaction. INV-01: the
        legacy writes a transfer record and moves no stock at all.
      </p>
    </Form>
  );
}
