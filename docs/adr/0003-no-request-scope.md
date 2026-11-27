# 0003. No request-scoped services; request context in `AsyncLocalStorage`

- **Status:** Accepted
- **Date:** 2026-11-03

## Context

The first draft offered `@Scoped()` services, one instance per request. NestJS documents that request scope bubbles up the injection chain, lowers performance, and recommends `AsyncLocalStorage` instead. .NET documents *captive dependencies*, where a singleton holds a shorter-lived service, and offers scope validation. Laravel Octane documents state leaking between requests when request data is injected into singletons. Sources are in [§14.1](../design/14-lessons-from-other-frameworks.md#141-dependency-injection).

## Decision

We will not offer a request scope. Services are singletons by default, with `container.transient()` as the only other lifetime. Per-request data (user, tenant, locale, trace id) lives in `AsyncLocalStorage` and is read through `ctx` or `currentContext()`. The container validates the graph at boot: it reports cycles with the full path and rejects singletons that hold disposable transients. In development, Factoria warns when a request object is captured by a singleton.

## Consequences

- No per-request instantiation cost and no scope bubbling.
- `inject()` works inside route handlers because each request runs in a container context.
- Code that needs per-request state reads it from the context instead of holding it in a field, which is a new habit for Laravel and NestJS developers.
- Every async boundary in the framework must preserve the `AsyncLocalStorage` context.

See [§6](../design/06-core.md).
