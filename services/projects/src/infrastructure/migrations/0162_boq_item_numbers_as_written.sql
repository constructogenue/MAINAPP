-- J-15-NO: a BOQ item number as the BOQ writes it.
--
-- `item_no` was an integer (0011), so the numbers Indian BOQs use, 1.1.2 for a sub-item and E-01 for an electrical one, were
-- refused as "not a number" or as "more precision than this field holds". It becomes text, as typed. Every number already
-- stored is a positive whole number (the contract took nothing else), so its text is its digits and the CHECK below holds
-- for every row there is.
--
-- The unique key `(tenant_id, project_id, section, item_no)` and its index are rebuilt by the type change itself, with their
-- names, tenant first as before; the policy pair is on the table and is untouched.
--
-- The shape: letters and digits in parts joined by a dot, a hyphen or a slash (1, 12, 1.1.2, E-01, B/4), at most 32
-- characters, and never only noughts: a part that is not a nought, or a letter, somewhere in it (0, 00 and 0.0 number
-- nothing; an item 0 was refused before, and still is). The contract says it in words first;
-- this is the rule when something else writes.

ALTER TABLE projects.boq_items ALTER COLUMN item_no TYPE text USING item_no::text;

ALTER TABLE projects.boq_items
  ADD CONSTRAINT boq_items_item_no_check
  CHECK (length(item_no) BETWEEN 1 AND 32 AND item_no ~ '^[A-Za-z0-9]+([./-][A-Za-z0-9]+)*$' AND item_no ~ '[1-9A-Za-z]');
