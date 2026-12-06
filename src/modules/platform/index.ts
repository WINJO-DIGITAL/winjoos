/**
 * The platform module's public surface. Other modules and the app import from "@/modules/platform" only; deep
 * imports into a module are refused by the lint rule, so internals can change freely.
 */
export * from "./domain/permissions";
export * from "./domain/auth-rules";
export { retryDelayMs } from "./domain/backoff";
export { recordAudit, recentAudit, type AuditEntry, type AuditRow } from "./audit";
export { setSecret, getSecret, listSecrets, deleteSecret, type SecretInfo } from "./secrets";
export { emit, subscribe, dispatchPending, type DomainEvent, type Subscriber } from "./outbox";
export {
  enqueue, claim, complete, fail, recoverStale, retryDead, queueStats, deadJobs, PermanentJobError,
  type Job, type EnqueueInput, type QueueStats, type DeadJob,
} from "./jobs";
export { enqueueDueSchedules } from "./scheduler";
export { createRegistry, handle, runTick, type Registry, type JobHandler, type TickOptions, type TickResult } from "./worker";
export { registerMaintenance } from "./maintenance";
export { checkHealth, THRESHOLDS, type Health } from "./health";
export { hitRateLimit } from "./rate-limit";
export {
  createUser, signIn, signOut, getSession, revokeAllSessions, beginTotpSetup, confirmTotpSetup, verifySecondFactor,
  remainingRecoveryCodes, SIGN_IN_IP_LIMIT, type SessionInfo, type SignInResult, type SecondFactorResult, type RequestMeta,
} from "./auth";
export { totpCode } from "./totp";
