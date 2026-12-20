-- Grant UPDATE on commercial document send columns added in 0177_client_documents_quote_proforma.sql
-- Migration 0097 granted column-level UPDATE on finance.client_invoices only for cancellation columns,
-- so recordClientDocumentSend failed with 42501 permission denied under app_runtime.

GRANT UPDATE (sent_at, sent_to_email, send_count, client_email) ON finance.client_invoices TO app_runtime;
