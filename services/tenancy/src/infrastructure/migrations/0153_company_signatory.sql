-- 0153 — the firm's authorised signatory, on its company profile (N-17).
--
-- Forward-only. Never edit this file.
--
-- Settings › Company says it holds the firm's legal identity, "name, address, PAN, the signatory", and had no field for the
-- signatory: who signs documents for the firm, as they are to read it ("Rekha Iyer, Director"). Free text, blank until a
-- person says; a default would name somebody who never agreed to sign. Every existing row takes the blank, so no back-fill
-- and no tenant context are needed.

ALTER TABLE tenancy.company_profile ADD COLUMN signatory text NOT NULL DEFAULT '';
ALTER TABLE tenancy.company_profile ADD CONSTRAINT company_profile_signatory_check CHECK (length(signatory) <= 200);
