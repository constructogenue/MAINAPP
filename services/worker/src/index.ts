/**
 * `services/worker` — the queue worker.
 *
 * CPU-bound work never runs in the request path: Node is single-threaded per
 * process, so a Typst render or a large BOQ export in a handler stalls every
 * other request on that instance (ADR-0011).
 *
 * Jobs run on pg-boss against the same Postgres — no Redis, so one less
 * container to operate and one less thing to back up, and enqueue is
 * transactional with the data it acts on (ADR-0010).
 *
 * The host imports this barrel to ask for a render and read it back; it never
 * imports `main.ts`, which is the worker process.
 */

export {
  escapeTypst,
  bindInputs,
  archiveRecord,
  withTerminology,
  RenderError,
  SANDBOX,
  type RenderRequest,
  type RenderArchive,
  type TemplateValue,
} from './domain/typst-render.js';
export {
  PURCHASE_ORDER_TEMPLATE,
  purchaseOrderRenderRequest,
  type PurchaseOrderForRender,
} from './domain/purchase-order.js';
export { TAX_INVOICE_TEMPLATE, taxInvoiceRenderRequest, type TaxInvoiceForRender } from './domain/tax-invoice.js';
export {
  requestRender,
  latestRender,
  claimRender,
  completeRender,
  failRender,
  failStuckRenders,
  abandonRender,
  renderKeys,
  MAX_ATTEMPTS,
  STUCK_RENDERING_MINUTES,
  type RenderRow,
} from './application/renders.js';
export {
  RENDER_QUEUE,
  RENDER_QUEUE_OPTIONS,
  RENDER_DEAD_QUEUE,
  RENDER_DEAD_QUEUE_OPTIONS,
  EXPORT_QUEUE,
  EXPORT_QUEUE_OPTIONS,
  EXPORT_DEAD_QUEUE,
  EXPORT_DEAD_QUEUE_OPTIONS,
  ensureQueues,
  QUEUE_SCHEMA,
  pgBossQueues,
  pgBossRenderQueue,
  memoryRenderQueue,
  memoryExportQueue,
  type RenderQueue,
  type RenderJob,
  type ExportQueue,
  type ExportJob,
} from './application/render-queue.js';
export { runRenderJob } from './application/render-job.js';
export { sweepStuckRenders, abandonRenderJob, handleDeadRenderJobs } from './application/stuck-renders.js';
export {
  requestExport,
  keyedExport,
  keepExportAnswer,
  getExport,
  exportKey,
  EXPORT_BATCH,
  abandonExportJob,
  handleDeadExportJobs,
  exportPlan,
  tableRows,
  exportManifest,
  type ExportDocument,
  runExportJob,
  EXPORT_ATTEMPTS,
  type ExportRow,
} from './application/tenant-export.js';
export { purgeExpiredIdempotencyKeys, purgeTenant } from './purge.js';
