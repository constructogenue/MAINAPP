-- The subjects of the other chains can be notified about (J-12): whoever a request lands on is told, as for a purchase order,
-- and so is whoever raised it when it is decided. `boq_schedule`'s id is the project's.

ALTER TABLE workflow.notifications
  DROP CONSTRAINT notifications_entity_check,
  ADD CONSTRAINT notifications_entity_check
    CHECK (entity_type IN (
      'project', 'purchase_order', 'change_order', 'boq_item', 'tenant_export',
      'payment_request', 'site_imprest', 'boq_schedule'
    ));
