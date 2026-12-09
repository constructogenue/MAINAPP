/**
 * `packages/service-kit` — the shared service runtime.
 *
 * M1 delivered the tenant context and correlated logging; M2 adds health
 * checks and error handling, which is what makes "a new service can be created
 * from the golden path" true rather than aspirational.
 *
 * `withTenant` is the only place a connection is acquired. No `pool` and no
 * `db` is exported from this package, deliberately: `pg-pool` does not roll
 * back on `release()`, so a handler that acquires a client directly can return
 * one to the pool still inside another tenant's transaction.
 */

export { createLogger, forRequest, type Logger, type LoggerOptions } from './logger.js';

export {
  withTenant,
  withoutTenant,
  systemPrincipal,
  systemContext,
  assertRuntimeRoleIsSafe,
  TenantContextError,
  type TenantTx,
} from './tenant-context.js';

export {
  liveness,
  readiness,
  databaseCheck,
  type DependencyCheck,
  type HealthStatus,
  type ReadinessReport,
} from './health.js';

export {
  ServiceError,
  ShownRefusal,
  toErrorResponse,
  isFault,
  SAFE_MESSAGES,
  type ErrorResponse,
} from './http-errors.js';

export {
  tenantMiddleware,
  RateLimited,
  Unidentified,
  credentialOf,
  tenantOf,
  keepRefusal,
  refusalIsKept,
  txOf,
  CTX_TENANT,
  CTX_TX,
  CTX_LOGGER,
  CTX_TRACE_ID,
  requestIdFor,
  type PrincipalResolver,
  type TenantMiddlewareOptions,
} from './http/tenant-middleware.js';

export {
  CTX_FILED_PROJECT,
  CTX_PROJECT_SCOPE,
  EVERY_PROJECT,
  filedProjectOf,
  projectScopeOf,
  setFiledProject,
  reaches,
  scopeParam,
  setProjectScope,
  type ProjectScope,
} from './http/project-scope.js';

export {
  auditRoutes,
  routesOf,
  TENANTLESS_ROUTES,
  RouteAuditError,
  type RegisteredRoute,
} from './http/route-audit.js';

export {
  readPage,
  keyset,
  precedingFilter,
  finishPage,
  encodeCursor,
  decodeCursor,
  type Cursor,
  type PageQuery,
  type PageLimits,
  type Keyset,
  type KeyType,
  type Page,
} from './paging.js';
export { isoWeeksEnding, type IsoWeek } from './weeks.js';
export {
  todayInIndia,
  addDays,
  daysBetween,
  weekdayLabel,
  businessWeek,
  financialWindow,
  type BusinessWeek,
  type FinancialPeriod,
  type FinancialWindow,
} from './calendar.js';

export {
  objectStoreFromEnv,
  s3ObjectStore,
  memoryObjectStore,
  storageConfigFromEnv,
  presignUrl,
  signHeaders,
  contentDisposition,
  StorageNotConfigured,
  StorageError,
  STORAGE_ENV,
  type ObjectStore,
  type PresignedPost,
  type StorageConfig,
  type StoredObject,
  type Signer,
} from './storage.js';

export {
  tracingFromEnv,
  tracingInto,
  tracingInMemory,
  defaultTracer,
  identify,
  recordFailure,
  SpanKind,
  SpanStatusCode,
  type Tracing,
  type FinishedSpan,
  type SpanIdentity,
  type Span,
  type Tracer,
} from './tracing.js';
export { databaseTlsFromEnv, DatabaseTlsRefused, type DatabaseTls } from './database-tls.js';

export { readZip, streamZip, writeZip, type StreamedZipEntry, type ZipEntry } from './zip.js';

export { phoneDigits, searchPattern } from './search.js';
