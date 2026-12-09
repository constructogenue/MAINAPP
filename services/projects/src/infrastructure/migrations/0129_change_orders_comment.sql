-- 0037's comment on this table names `original_value` as what variations add to. Since RPT-F-9 it is a
-- signed agreement's value where there is one; a comment is read by whoever writes the next query.

COMMENT ON TABLE projects.change_orders IS
  'Variations. The current contract value is what was agreed (a signed commercial agreement, else '
  'projects.original_value) plus the client_approved rows here, derived by contract-value.ts and by '
  'contractValue() in the domain. The legacy adds cost_impact into the contract value in place (CO-02) '
  'and never checks the status before doing it, so approving twice pays twice (CO-04).';
