/**
 * Liveness and readiness probes of `@factoria-js/health` at its default `/health` path. Shared by request logging
 * (which skips them) and maintenance mode (which keeps them answering while the app is down).
 */
export const DEFAULT_HEALTH_PATHS: readonly string[] = Object.freeze(['/health/live', '/health/ready'])
