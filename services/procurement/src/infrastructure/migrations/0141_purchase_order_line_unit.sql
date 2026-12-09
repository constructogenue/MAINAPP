-- 0141 — an order line's unit (O-01).
--
-- Forward-only. Never edit this file.
--
-- An order line carried a quantity and no unit: "15" of a duct with nothing to say whether that is metres or lengths, on a
-- document a vendor acts on. The BOQ line an order is raised from has one (`projects.boq_items.uom`), and the order now
-- keeps it; a line written by hand gives its own. NULL for every line written before this, which is honest: nobody
-- recorded one, and none is invented. 1 to 24 characters, trimmed: the bound the BOQ and order contracts put on a unit. A
-- BOQ line's own column is unbounded, so an order raised from one takes its unit trimmed, or none where it does not fit
-- (`orderUnit`, services/procurement/src/application/from-boq.ts).
--
-- A column on an existing tenant table: its policies, grants and composite keys are unchanged.

ALTER TABLE procurement.purchase_order_lines ADD COLUMN uom text;

ALTER TABLE procurement.purchase_order_lines
  ADD CONSTRAINT purchase_order_lines_uom_check CHECK (uom IS NULL OR (length(uom) BETWEEN 1 AND 24 AND uom = btrim(uom)));

COMMENT ON COLUMN procurement.purchase_order_lines.uom IS
  'The unit the quantity counts (m, sqm, nos), as the order states it. NULL when the line was written with none.';
