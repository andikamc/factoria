/**
 * Locked public contracts of `@factoria-js/core`.
 *
 * Every implementation in this package conforms to these types. Changing an exported
 * type here changes the plugin API and needs an ADR.
 *
 * Augmentable interfaces (`ContainerBindings`, `Hooks`, `HookResults`, `Events`, `Config`,
 * `EnvValues`, `HttpContext`, `RequestContext`, `ExtensionPoints`) are extended by apps and
 * plugins through `declare module '@factoria-js/core' { … }`.
 */

// ─────────────────────────────────────────────────────────────────────────────
// Standard Schema v1 — copied from https://github.com/standard-schema/standard-schema
// (packages/spec/src/index.ts). The spec asks implementers to copy the types.
// ─────────────────────────────────────────────────────────────────────────────

/** The Standard Schema interface. */
export interface StandardSchemaV1<Input = unknown, Output = Input> {
  readonly '~standard': StandardSchemaV1.Props<Input, Output>
}

export declare namespace StandardSchemaV1 {
  export interface Props<Input = unknown, Output = Input> {
    readonly version: 1
    readonly vendor: string
    readonly validate: (
      value: unknown,
      options?: StandardSchemaV1.Options | undefined,
    ) => Result<Output> | Promise<Result<Output>>
    readonly types?: Types<Input, Output> | undefined
  }
  export type Result<Output> = SuccessResult<Output> | FailureResult
  export interface SuccessResult<Output> {
    readonly value: Output
    readonly issues?: undefined
  }
  export interface Options {
    readonly libraryOptions?: Record<string, unknown> | undefined
  }
  export interface FailureResult {
    readonly issues: ReadonlyArray<Issue>
  }
  export interface Issue {
    readonly message: string
    readonly path?: ReadonlyArray<PropertyKey | PathSegment> | undefined
  }
  export interface PathSegment {
    readonly key: PropertyKey
  }
  export interface Types<Input = unknown, Output = Input> {
    readonly input: Input
    readonly output: Output
  }
  export type InferInput<Schema extends StandardSchemaV1> = NonNullable<Schema['~standard']['types']>['input']
  export type InferOutput<Schema extends StandardSchemaV1> = NonNullable<Schema['~standard']['types']>['output']
}

// ─────────────────────────────────────────────────────────────────────────────
// Shared helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Removes a registration (listener, hook, subscription). Idempotent. */
export type Unsubscribe = () => void

/** A value, or a loader returning it (directly, as a promise, or as an ES module default export). */
export type Lazy<T> = T | (() => T | Promise<T> | Promise<{ readonly default: T }>)

/** Turns an augmentable map entry into an argument tuple; `never` when the entry is not a tuple. */
export type ArgsOf<T> = T extends readonly unknown[] ? T : never

/** Version of the plugin API checked against `requires.factoria` (covered by the compatibility promise). */
export const FACTORIA_API_VERSION = '1.0.0'

/** Names of the `node:diagnostics_channel` TracingChannels published by Factoria. */
export const TRACING_CHANNELS = {
  httpRequest: 'factoria:http.request',
  dbQuery: 'factoria:db.query',
  viewRender: 'factoria:view.render',
  jobProcess: 'factoria:job.process',
  commandRun: 'factoria:command.run',
} as const

export type TracingChannelName = (typeof TRACING_CHANNELS)[keyof typeof TRACING_CHANNELS]

// ─────────────────────────────────────────────────────────────────────────────
// Errors. Every code thrown by the framework is listed here,
// so `fct explain <code>` always has an entry.
// ─────────────────────────────────────────────────────────────────────────────

export interface ErrorCodeInfo {
  /** Stable, short summary; used as the Problem Details `title`. */
  readonly title: string
  /** HTTP status used when the error reaches an HTTP response. */
  readonly status: number
  /** What happened. */
  readonly description: string
  /** How to fix it. */
  readonly fix: string
}

export const ERROR_CODES = {
  FCT_E001: { title: 'Dependency cycle', status: 500, description: 'The container found a dependency cycle while resolving a service. The message shows the full path, e.g. A → B → C → A.', fix: 'Break the cycle: move the shared logic into a third service, or resolve one side lazily inside a method instead of a field. There is no forwardRef().' },
  FCT_E002: { title: 'Captive dependency', status: 500, description: 'A singleton holds a transient service that has dispose() or [Symbol.asyncDispose]; the transient would live as long as the singleton and never be disposed on time.', fix: 'Make the dependency a singleton, or create it inside the method that uses it and dispose it there.' },
  FCT_E003: { title: 'Unresolvable service', status: 500, description: 'The container has no binding for the requested token and cannot construct it (abstract class, InjectionToken, binding key, or a constructor that needs arguments).', fix: 'Register a binding with container.singleton(), container.transient() or container.instance() in a provider or plugin register().' },
  FCT_E004: { title: 'Resolve during register', status: 500, description: 'A service was resolved while providers and plugins were still registering, before every binding existed.', fix: 'Only bind services in register(); resolve them in boot() or later.' },
  FCT_E005: { title: 'inject() outside a container context', status: 500, description: 'inject() was called outside a class field initializer resolved by the container and outside a request or container.run() scope.', fix: 'Call inject() in a field of a class resolved by the container, in a route handler, or wrap the call in container.run().' },
  FCT_E010: { title: 'Invalid environment', status: 500, description: 'One or more environment variables are missing or malformed. Every failing variable is listed.', fix: 'Fix the listed variables in .env, .env.[APP_ENV] or the process environment; see start/env.ts for the rules.' },
  FCT_E011: { title: 'Invalid config', status: 500, description: 'A config file exports a forbidden key (__proto__, constructor, prototype) or a value that cannot be merged.', fix: 'Rename the key; config objects must be plain data.' },
  FCT_E020: { title: 'Missing required plugin', status: 500, description: 'A plugin lists another plugin in requires.plugins that is not registered in factoria.config.ts for this environment.', fix: 'Install the missing plugin with `fct add <name>` or register it in factoria.config.ts.' },
  FCT_E021: { title: 'Plugin dependency cycle', status: 500, description: 'Plugins require each other in a cycle, so no load order exists.', fix: 'Remove one of the requires.plugins entries in the cycle shown in the message.' },
  FCT_E022: { title: 'Incompatible Factoria version', status: 500, description: 'A plugin declares a requires.factoria range that does not include the running plugin API version.', fix: 'Upgrade the plugin, or use a Factoria version inside its declared range.' },
  FCT_E023: { title: 'Duplicate plugin name', status: 500, description: 'Two registered plugins share the same name; plugin names must be unique.', fix: 'Remove the duplicate registration or rename one of the plugins.' },
  FCT_E024: { title: 'Invalid plugin config', status: 500, description: 'The options passed to a plugin failed its config schema.', fix: 'Fix the options shown in the message in factoria.config.ts.' },
  FCT_E025: { title: 'Plugin lifecycle failure', status: 500, description: 'A plugin or provider threw inside register, boot, start, ready or shutdown. The message is prefixed with its name.', fix: 'Read the cause; it comes from the named plugin or provider.' },
  FCT_E026: { title: 'Invalid lifecycle transition', status: 500, description: 'An application lifecycle method was called out of order (register → boot → start → ready → shutdown).', fix: 'Call app.run() or the lifecycle methods in order, once each.' },
  FCT_E027: { title: 'Shutdown timeout', status: 500, description: 'A shutdown handler did not finish within the configured timeout and was cut off; the process exits non-zero.', fix: 'Make the named shutdown handler finish faster, or raise shutdownTimeout in factoria.config.ts.' },
  FCT_E028: { title: 'Core service rebind', status: 500, description: 'A plugin bound or swapped a core service token (Logger, Config, Hooks, Events, EventEmitter, Encrypter, Hasher) that the application owns, during its register() or boot(). The check stops a plugin from replacing a core service by accident; it is not an isolation boundary, and plugins run with full trust in the app\'s process.', fix: 'Bind the plugin\'s own token instead, or replace the core service in the application itself, in one of its providers, or with container.swap() in a test.' },
  FCT_E030: { title: 'Decryption failed', status: 500, description: 'The payload was not produced by APP_KEY or any key in APP_PREVIOUS_KEYS, was tampered with, or used another purpose.', fix: 'Check that APP_KEY and APP_PREVIOUS_KEYS contain the key that encrypted the data.' },
  FCT_E031: { title: 'Invalid APP_KEY', status: 500, description: 'APP_KEY (or an entry of APP_PREVIOUS_KEYS) is missing or is not `base64:` followed by 32 random bytes.', fix: 'Generate one with `node -e "console.log(\'base64:\'+crypto.randomBytes(32).toString(\'base64\'))"`.' },
  FCT_E040: { title: 'Not Found', status: 404, description: 'No route matches the request path.', fix: 'Check the URL, or run `fct route:list` to see the registered routes.' },
  FCT_E041: { title: 'Method Not Allowed', status: 405, description: 'A route matches the path but not the HTTP method. The Allow header lists the accepted methods.', fix: 'Use one of the methods in the Allow header.' },
  FCT_E042: { title: 'Validation failed', status: 422, description: 'The request params, query or body failed the route schema. The errors member lists each failing field as a JSON Pointer.', fix: 'Fix the fields listed in errors.' },
  FCT_E043: { title: 'Payload Too Large', status: 413, description: 'The request body is larger than the route or global limit (1 MB JSON by default), or a multipart file is larger than its maxFileSize.', fix: 'Send a smaller body, or raise the limit for the route.' },
  FCT_E044: { title: 'Request timeout', status: 503, description: 'The handler did not finish within the request timeout (30 s by default); ctx.signal was aborted.', fix: 'Make the handler faster, pass ctx.signal to slow I/O, or raise the timeout for the route.' },
  FCT_E045: { title: 'Invalid route pattern', status: 500, description: 'A route pattern contains free-form regex or an invalid segment. Patterns allow literal segments, :param, :param? and a trailing *wildcard.', fix: 'Rewrite the pattern without regex; validate formats with a params schema instead.' },
  FCT_E046: { title: 'Duplicate route', status: 500, description: 'Two routes share the same name, or the same method and pattern.', fix: 'Rename one of the routes with the name option, or remove the duplicate.' },
  FCT_E047: { title: 'Malformed body', status: 400, description: 'The request body could not be parsed for its Content-Type.', fix: 'Send a well-formed body that matches the Content-Type header.' },
  FCT_E048: { title: 'Unsupported Media Type', status: 415, description: 'The route expects a body but the Content-Type is not supported (application/json, application/x-www-form-urlencoded, text/plain).', fix: 'Send one of the supported content types.' },
  FCT_E049: { title: 'Internal Server Error', status: 500, description: 'An unexpected error happened while handling the request. Details are logged with the request id, never sent to the client.', fix: 'Look up the request id in the logs.' },
  FCT_E050: { title: 'Invalid response', status: 500, description: 'The handler returned a value that does not match the route response schema.', fix: 'Return a value that matches the response schema, or fix the schema.' },
  FCT_E051: { title: 'Unknown route name', status: 500, description: 'route() was called with a route name or parameters that do not exist.', fix: 'Run `fct route:list`; regenerate route types with `fct route:types`.' },
  FCT_E060: { title: 'Unknown command', status: 500, description: 'The fct command does not exist in the framework or in any registered plugin.', fix: 'Run `fct --help` for the list of commands.' },
  FCT_E061: { title: 'Invalid command arguments', status: 500, description: 'An argument or flag is missing, unknown, or has the wrong type.', fix: 'Run `fct <command> --help`.' },
  FCT_E063: { title: 'Recipe not found', status: 500, description: 'fct add found no recipe for the package: it is neither a built-in recipe nor does the installed package export "./recipe".', fix: 'Check the package name, or add a "./recipe" export with defineRecipe() to the package.' },
  FCT_E064: { title: 'Recipe cannot be applied', status: 500, description: 'A recipe step cannot be applied safely: factoria.config.ts does not have the expected shape, a file the recipe writes already exists with other content, or the result would not be valid TypeScript.', fix: 'Apply the change printed in the message by hand, or bring factoria.config.ts back to the `export default defineConfig({ … })` shape and run fct add again.' },
  FCT_E065: { title: 'Package install failed', status: 500, description: 'The package manager exited with an error while fct add installed the recipe packages. No project file was changed.', fix: 'Run the printed install command yourself to see its output, fix the cause, then run fct add again.' },
  FCT_E070: { title: 'Database connection failed', status: 503, description: 'A database connection could not be opened, or the named connection is not configured. The message names the connection; credentials are never shown.', fix: 'Check the connection settings in config/database.ts and that the database server is reachable.' },
  FCT_E071: { title: 'Query failed', status: 500, description: 'The database rejected a query. The message carries the engine error; constraint violations keep the engine code in meta.', fix: 'Read the engine error in the message and the SQL in the logs (bindings are not logged).' },
  FCT_E072: { title: 'Unsafe migration', status: 500, description: 'A migration contains an operation that can lock or break a live database (for example a non-concurrent index on PostgreSQL). Nothing was run.', fix: 'Use the safe alternative printed in the message, or call safetyAssured(reason) in the migration after reviewing it.' },
  FCT_E073: { title: 'Record not found', status: 404, description: 'firstOrFail() found no row matching the query.', fix: 'Check the query conditions, or use first() and handle undefined.' },
  FCT_E074: { title: 'Unscoped write', status: 500, description: 'update() or delete() was called on a query without any where() condition, which would change every row.', fix: 'Add a where() condition, or use rawQuery() if every row really must change.' },
  FCT_E075: { title: 'Invalid query', status: 500, description: 'The query builder was given an invalid identifier, operator, pagination value or cursor.', fix: 'Fix the argument named in the message; identifiers are column or table names, never SQL.' },
  FCT_E076: { title: 'Transaction already finished', status: 500, description: 'A query, commit or rollback ran on a transaction that was already committed or rolled back.', fix: 'Do not use a transaction after commit() or rollback(); start a new one.' },
  FCT_E080: { title: 'Relation not loaded', status: 500, description: 'Code read a relation that was not loaded with with(). Lazy loading is forbidden in local and test environments, so N+1 queries are found before production; in production the access is logged and the relation is empty.', fix: 'Add the relation to with(...) on the query, or call await model.load(\'relation\').' },
  FCT_E081: { title: 'Unchecked input', status: 500, description: 'create(), update() or fill() received a value that is not a plain object. Raw request data must go through a validator schema or Model.fill(input, allowList); passing `any` or `unknown` to create() is a type error, so fields such as isAdmin cannot slip in.', fix: 'Validate the input with a schema first, or pass it through Model.fill(input, [\'name\', \'email\']).' },
  FCT_E082: { title: 'Unknown model attribute', status: 500, description: 'A query, relation or factory named a column or relation the model does not define.', fix: 'Check the name against Model.define(…); relations are listed with with().' },
  FCT_E083: { title: 'Duplicate value', status: 422, description: 'A unique constraint rejected the value. The errors member names the field.', fix: 'Choose another value for the field in the error list.' },
  FCT_E084: { title: 'Related record missing', status: 422, description: 'A foreign key points to a record that does not exist, or the record is still referenced.', fix: 'Check the id in the field named in the error list.' },
  FCT_E090: { title: 'Session unavailable', status: 500, description: 'ctx.session was used on a route without the session middleware, or the session store failed.', fix: 'Add the session() plugin and its middleware to the route group, and check the session store connection.' },
  FCT_E091: { title: 'Cross-site request rejected', status: 403, description: 'The CSRF guard rejected a state-changing request: Sec-Fetch-Site (or Origin) shows another site, the form token is missing or wrong, or a JSON API got a simple content type.', fix: 'Send the request from an allowed origin, include the CSRF token in HTML forms, and send JSON with Content-Type: application/json.' },
  FCT_E092: { title: 'Too many requests', status: 429, description: 'The route rate limit was exceeded. Retry-After says when to try again.', fix: 'Wait for the time in Retry-After, or raise the limit for the route.' },
  FCT_E093: { title: 'Unauthenticated', status: 401, description: 'The route needs a signed-in user or a valid API token.', fix: 'Sign in, or send Authorization: Bearer <token>.' },
  FCT_E094: { title: 'Forbidden', status: 403, description: 'The user or token is authenticated but a policy or a token ability does not allow this action.', fix: 'Use an account or token with the required ability, or change the policy.' },
  FCT_E095: { title: 'Sign-in failed', status: 400, description: 'The OIDC sign-in could not be completed: state or PKCE verifier mismatch, an invalid ID token, or the provider refused.', fix: 'Start the sign-in again; check the provider discovery URL, client id and redirect URI.' },
  FCT_E096: { title: 'Lock not acquired', status: 409, description: 'A cache lock or funnel slot could not be acquired within the wait time.', fix: 'Retry later, or raise the wait time or the funnel limit.' },
  FCT_E097: { title: 'Cache store failed', status: 503, description: 'The cache store failed and no failover store answered.', fix: 'Check the cache store connection, or add a failover store.' },
  FCT_E098: { title: 'Build failed', status: 500, description: 'fct build could not produce the production build.', fix: 'Read the compiler errors in the message and fix them; run pnpm typecheck first. If esbuild did not load, reinstall @factoria-js/console (pnpm install) or build with --no-minify.' },
  FCT_E099: { title: 'Project already exists', status: 500, description: 'fct new or a generator would overwrite an existing file or directory.', fix: 'Choose another name, or remove the existing file first.' },
  FCT_E100: { title: 'Job failed', status: 500, description: 'A queued job threw on its last attempt and was moved to the failed jobs table.', fix: 'Read the stored error with fct queue:failed, fix the cause, then fct queue:retry <id>.' },
  FCT_E101: { title: 'Unknown job', status: 500, description: 'A worker received a job whose name is not registered.', fix: 'Register the job with defineJob() in a module the worker loads.' },
  FCT_E102: { title: 'Task already running', status: 409, description: 'A scheduled task with withoutOverlapping() or onOneServer() is still running elsewhere.', fix: 'Nothing to do: the next run starts after the current one ends.' },
  FCT_E103: { title: 'Mail not sent', status: 502, description: 'The mail transport refused or could not deliver the message.', fix: 'Check the SMTP host, port, credentials and TLS settings.' },
  FCT_E104: { title: 'Unsafe file', status: 422, description: 'An upload was refused: its size, type or name is not allowed, or a path tried to leave the disk root.', fix: 'Send an allowed file type within the size limit.' },
  FCT_E105: { title: 'File not found', status: 404, description: 'The requested file does not exist on the disk.', fix: 'Check the path or key.' },
  FCT_E106: { title: 'Outbound request refused', status: 502, description: 'The HTTP client refused a request: the URL resolves to a private, loopback or metadata address (SSRF protection), or the request was not faked in a test.', fix: 'Use a public URL, add the host to allowHosts, or fake the request in the test.' },
  FCT_E107: { title: 'Outbound request failed', status: 502, description: 'The remote server failed or timed out after every retry.', fix: 'Check the remote service; raise the timeout or retries if needed.' },
  FCT_E108: { title: 'Invalid webhook', status: 401, description: 'A webhook delivery had a missing or wrong signature, an old timestamp, or a replayed id. It was not processed.', fix: 'Check the signing secret on both sides and the server clock.' },
  FCT_E109: { title: 'Template error', status: 500, description: 'A template failed to compile or render. The message names the file and line.', fix: 'Fix the template at the line shown.' },
  FCT_E110: { title: 'Asset not in manifest', status: 500, description: '@vite referenced an entry that the Vite production manifest does not list.', fix: 'Run vite build and check the entry path.' },
  FCT_E111: { title: 'Translation missing', status: 500, description: 'A message key has no translation in the requested or fallback locale.', fix: 'Add the key to the locale file.' },
  FCT_E112: { title: 'Duplicate request in progress', status: 409, description: 'A request with the same Idempotency-Key is still being processed.', fix: 'Wait and retry with the same key.' },
  FCT_E113: { title: 'Idempotency key reused', status: 422, description: 'The Idempotency-Key was used before with a different request body.', fix: 'Use a new key for a different request.' },
  FCT_E114: { title: 'Tenant not resolved', status: 404, description: 'No tenant matches the request domain, subdomain, path or header.', fix: 'Check the tenant identifier, or register the tenant.' },
  FCT_E115: { title: 'Cross-tenant access', status: 403, description: 'Code tried to read or write data of another tenant.', fix: 'Run the work inside the right tenant context.' },
  FCT_E116: { title: 'Broadcast failed', status: 503, description: 'A broadcast message could not be stored or relayed to other instances.', fix: 'Check the broadcast database connection.' },
  FCT_E117: { title: 'Breaking API change', status: 500, description: 'The OpenAPI document removed or narrowed something the previous release offered, without a major version bump.', fix: 'Restore the field, or release a major version.' },
  FCT_E118: { title: 'Encrypted env invalid', status: 500, description: 'The encrypted env file could not be decrypted with the given key, or it was modified.', fix: 'Check FACTORIA_ENV_KEY, or re-encrypt the file from the plain .env.' },
  FCT_E119: { title: 'WebSocket closed', status: 400, description: 'A WebSocket connection was closed by the server: invalid frame, message too large, rate limit, failed handshake auth, or an origin that is not allowed.', fix: 'Read the close code and reason sent with the close frame.' },
  FCT_E120: { title: 'Upsert conflict', status: 409, description: 'An atomic upsert found an existing row with the same unique key, but that row does not match the rest of the lookup, so it was not reused or overwritten.', fix: 'Include every column of the unique key in the lookup, or resolve the conflicting row first.' },
  FCT_E121: { title: 'Change history failed', status: 500, description: 'Recording the change history of a write failed. The write itself was kept; only the history entry is missing.', fix: 'Check that the change-history table exists (run the migration) and read the logged cause.' },
  FCT_E122: { title: 'Database unavailable', status: 503, description: 'The database did not accept connections, also after retrying and a fresh probe connection.', fix: 'Check the database server, its connection limit and the network. Requests succeed again once it answers.' },
  FCT_E123: { title: 'Connection refused by registry', status: 403, description: 'A runtime database connection was refused: its host is not on the allow-list, or it resolves to a private or loopback address that is not allowed.', fix: 'Add the host or network to the registry allow-list, or use a configured connection.' },
  FCT_E124: { title: 'Invalid multipart body', status: 400, description: 'The multipart/form-data body is malformed, has too many parts, files or fields, or a field exceeds its size limit.', fix: 'Send a well-formed multipart body within the limits of the route (files, fields, size per field).' },
  FCT_E125: { title: 'Multipart upload failed', status: 502, description: 'An S3 multipart upload failed; the parts already sent were aborted so no partial object remains.', fix: 'Check the bucket, credentials and network, then retry the upload.' },
  FCT_E126: { title: 'Export already running', status: 409, description: 'An export with the same key for the same user is still running, so a second one was not started.', fix: 'Wait for the running export to finish, or follow its status instead of starting another.' },
  FCT_E127: { title: 'Import failed', status: 422, description: 'An import batch could not be staged, validated or committed. Rows already committed stay; the batch can resume or be rolled back.', fix: 'Download the rejected rows, fix them, and resume or roll back the batch.' },
  FCT_E128: { title: 'Unknown report field', status: 400, description: 'A filter, sort, dimension, measure or aggregate names a field that the report or dataset does not declare.', fix: 'Use one of the fields the report declares; the error lists them.' },
  FCT_E129: { title: 'Rollback refused', status: 409, description: 'An import rollback or undo was refused because the rows changed since, or restoring them would create duplicates.', fix: 'Review the rows that changed since the import and correct them by hand.' },
  FCT_E130: { title: 'Impersonation refused', status: 403, description: 'Signing in as another user was refused: the actor may not impersonate, the target is protected, or the impersonation was ended because the actor changed.', fix: 'Grant the impersonate ability to the actor, or pick a target that is not protected.' },
  FCT_E131: { title: 'Device limit reached', status: 409, description: 'The user already has the maximum number of active sessions for this kind of device.', fix: 'Sign out on another device, or wait until an idle session expires.' },
  FCT_E132: { title: 'Destructive command not confirmed', status: 400, description: 'A destructive command was stopped because the target database name was not confirmed at an interactive terminal.', fix: 'Type the exact database name when asked, or run it non-interactively with --force.' },
  FCT_E133: { title: 'Workbook write cancelled', status: 499, description: 'A spreadsheet write stopped because its AbortSignal fired; the output is incomplete and was not finished.', fix: 'Nothing to fix if the cancel was intended; otherwise check what aborted the signal (a timeout, a stopped job).' },
  FCT_E134: { title: 'Spreadsheet read limit exceeded', status: 422, description: 'An uploaded workbook went over a read limit (uncompressed size, compression ratio, entry count, shared strings or rows); meta.limit names it. This is how a zip bomb is refused.', fix: 'Upload a smaller file, or raise that limit in readWorkbook({ limits }) if the file is trusted.' },
  FCT_E135: { title: 'Not a readable workbook', status: 422, description: 'The upload is not an XLSX file, or the requested sheet or header row is missing.', fix: 'Upload an .xlsx file saved by Excel, LibreOffice or Google Sheets, and check the sheet name.' },
  FCT_E136: { title: 'Spreadsheet write limit exceeded', status: 500, description: 'A write went past what the format allows: more than 16 384 columns, 1 048 576 rows with maxRows "error", a row after the sheet ended, or too many merged ranges.', fix: 'Split the data over more sheets (maxRows: "split", the default), or write fewer columns.' },
  FCT_E137: { title: 'Form submission rejected', status: 422, description: 'The form trap caught the submission: the hidden trap field was filled in or missing, or the form was sent sooner than minSeconds after it was rendered. meta.reason names which.', fix: 'Render the form with @formTrap (or formTrap.html()), leave the trap field empty, and do not submit faster than minSeconds.' },
  FCT_E138: { title: 'Work stalled', status: 503, description: 'Long-running work made no progress within its stall timeout and was aborted by a StallWatchdog; meta.stage names the step it was in and meta.idleMs how long it was idle.', fix: 'Find out why that step stopped making progress (a hung query, upload or remote server), or raise the stall timeout if the step is just slow.' },
  FCT_E139: { title: 'Disk is read-only', status: 500, description: 'A write, copy, move, delete or visibility change was attempted on a storage disk wrapped with readOnly().', fix: 'Write to a disk that is not read-only, or remove the readOnly() wrapper from its configuration.' },
  FCT_E140: { title: 'Storage operation not supported', status: 500, description: 'The storage disk does not implement this operation, for example listing directories on a custom disk or a temporary upload URL on the local disk; meta.operation names it.', fix: 'Use a disk driver that supports the operation, or implement the optional method on the custom disk.' },
  FCT_E141: { title: 'Invalid client SQL', status: 422, description: 'SQL text supplied by a client was refused before running: it is empty, holds more than one statement, or has an unterminated string, identifier or comment.', fix: 'Send exactly one complete SQL statement.' },
  FCT_E142: { title: 'Invalid pagination cursor', status: 422, description: 'A cursor passed to cursorPaginate() is malformed or was made for a query with a different ordering.', fix: 'Ask for the first page without a cursor, and pass back only a cursor that a page returned.' },
  FCT_E143: { title: 'Export timed out', status: 503, description: 'A tracked export run did not finish within createExports({ timeoutMs }) and was aborted; meta.runId and meta.timeoutMs name it.', fix: 'Narrow the export (filters, columns), raise timeoutMs, or set stallMs to fail sooner when no rows arrive.' },
  FCT_E144: { title: 'Invalid queue options', status: 500, description: 'A queue or job option is invalid: priority, unique key or window, debounce, concurrency or rate limit, a chain or batch definition, or a signal wait.', fix: 'Fix the option named in the message where the job or queue is defined.' },
  FCT_E145: { title: 'Job signal wait timed out', status: 500, description: 'A job waiting for a signal did not receive it before its timeout.', fix: 'Send the signal sooner, or raise the wait timeout of the job step.' },
  FCT_E146: { title: 'Down for maintenance', status: 503, description: 'The application is in maintenance mode (`fct down`); a bypass secret or an allowed IP lets requests through.', fix: 'Wait until maintenance mode ends, or send the bypass secret or come from an allowed IP.' },
  FCT_E147: { title: 'Unsupported API version', status: 400, description: 'The requested API version (header, path or query) is not one the route serves.', fix: 'Use one of the versions the route lists in its error or in the API document.' },
  FCT_E148: { title: 'Circuit open', status: 503, description: 'An HTTP client circuit breaker is open for the target after repeated failures; requests are refused until the cool-down ends.', fix: 'Wait for the cool-down, check the remote service, or lower the failure threshold only if the target is known to be healthy.' },
  FCT_E149: { title: 'Stale model', status: 409, description: 'Optimistic locking: the row\'s version changed since it was read, so the update was refused.', fix: 'Read the row again, merge the change, and save with the new version.' },
  FCT_E150: { title: 'Resumable upload refused', status: 409, description: 'A tus upload request was refused (offset mismatch, unknown or expired upload, size over limit); meta.reason says which, and the status may be 404, 410, 412, 413 or 415.', fix: 'Resume from the offset the server reports with HEAD, or start a new upload when the earlier one expired.' },
  FCT_E151: { title: 'Invalid one-time password', status: 401, description: 'A TOTP or recovery code did not verify.', fix: 'Enter the current code from the authenticator app, or use an unused recovery code.' },
  FCT_E152: { title: 'Passkey verification failed', status: 401, description: 'A WebAuthn registration or assertion did not verify: challenge, origin, RP ID, signature or signature counter.', fix: 'Retry the passkey ceremony on the same origin the passkey was registered for; check the RP ID and origin settings.' },
  FCT_E153: { title: 'Invalid login link', status: 401, description: 'A magic login link is invalid, expired or already used.', fix: 'Request a new login link and open it once, within its lifetime.' },
  FCT_E154: { title: 'Password found in a breach', status: 422, description: 'The password appears in a known breach corpus, checked by k-anonymity so only a hash prefix leaves the server.', fix: 'Choose a password that has not appeared in a data breach.' },
  FCT_E155: { title: 'Captcha failed', status: 422, description: 'The captcha token was missing or did not verify.', fix: 'Solve the captcha again and send the new token with the request.' },
  FCT_E156: { title: 'Audit chain broken', status: 500, description: 'An activity-log hash chain does not verify; meta names the first bad entry.', fix: 'Compare the entry named in meta with a backup, and restore the altered rows.' },
  FCT_E157: { title: 'Disallowed query parameter', status: 400, description: 'A filter, sort, include or field in the request is not in the allowed list of the route.', fix: 'Use one of the allowed names; the error lists them.' },
  FCT_E158: { title: 'AI provider request failed', status: 502, description: 'The AI provider returned an error or an unusable response.', fix: 'Check the provider API key, model name and quota, then retry; read the provider status in the message.' },
  FCT_E159: { title: 'PDF rendering failed', status: 500, description: 'The headless browser could not render the PDF: the binary is missing, rendering timed out, or the browser crashed.', fix: 'Install Chromium or set its path, raise the render timeout, and check the HTML for heavy or broken resources.' },
  FCT_E160: { title: 'Notification delivery failed', status: 502, description: 'A push, SMS or WhatsApp provider refused or failed to send the message.', fix: 'Check the provider credentials, the recipient address or number, and the provider status.' },
  FCT_E161: { title: 'Invalid GeoIP database', status: 500, description: 'The MaxMind database file (.mmdb) is missing or malformed.', fix: 'Check the path to the .mmdb file and download it again if it is damaged.' },
  FCT_E162: { title: 'Database backup failed', status: 500, description: 'The database dump tool failed, or it is not installed.', fix: 'Install the dump tool for the engine (pg_dump or mysqldump) or fix the connection settings, then run the backup again.' },
  FCT_E163: { title: 'Media conversion failed', status: 500, description: 'A media conversion callback threw an error or produced no output.', fix: 'Fix the conversion callback; it must return the converted file.' },
  FCT_E164: { title: 'Invalid barcode content', status: 422, description: 'The text cannot be encoded in the chosen symbology, or it is longer than that symbology can hold.', fix: 'Use characters the symbology supports, or a shorter text, or choose another symbology.' },
  FCT_E165: { title: 'Row lock not available', status: 409, description: 'A row lock taken with NOWAIT could not be acquired because another transaction holds it.', fix: 'Retry later, or wait for the lock with a plain lock instead of NOWAIT.' },
  FCT_E166: { title: 'Telemetry export failed', status: 500, description: 'The OTLP or metrics exporter failed to send its data.', fix: 'Check the collector endpoint and its network path; the data is dropped after the retries.' },
  FCT_E167: { title: 'Unknown route or missing URL parameter', status: 500, description: 'Building a URL for a named route failed: no route has that name, or a required parameter is missing.', fix: 'Check the route name with `fct route:list`, and pass every required parameter.' },
  FCT_E168: { title: 'Invalid Turbine options', status: 500, description: 'The Turbine supervisor was given an option it cannot use: a worker count below 1, a limit that is not a positive number, or an unreadable entry.', fix: 'Check the value named in the message against `fct turbine:start --help`.' },
  FCT_E169: { title: 'Turbine worker crash loop', status: 500, description: 'Workers exited unexpectedly more times than the crash-loop limit allows within its window, so Turbine stopped every worker.', fix: 'Fix the crash shown in the worker logs, then restart Turbine. The process exits 1 so Docker or Kubernetes restarts it.' },
  FCT_E170: { title: 'No running Turbine instance', status: 500, description: 'turbine:reload or turbine:stop found no state file, or the process named in it is not running.', fix: 'Start Turbine with `fct turbine:start` first, or check the state file path in storage/framework/turbine.json.' },
  FCT_E171: { title: 'Turbine store unavailable', status: 500, description: 'turbineStore() could not reach the Turbine primary: the store did not answer in time, or it was created outside Turbine with fallback "error".', fix: 'Run the app under `fct turbine:start`, check that the primary is not blocked, or create the store with fallback "memory" outside Turbine.' },
  FCT_E172: { title: 'Turbine task failed', status: 500, description: 'A task run by concurrently() threw, its module could not be loaded, or it exceeded timeoutMs; the remaining tasks were terminated.', fix: 'Read the cause and the task index in the error, fix the task module or raise timeoutMs.' },
  FCT_E062: { title: 'Project config not found', status: 500, description: 'factoria.config.ts was not found in the current directory or its parents.', fix: 'Run the command inside a Factoria project, or create factoria.config.ts with defineConfig().' },
  FCT_E501: { title: 'SSE bootstrap buffer overflow', status: 502, description: 'createBootstrapSseBuffer() held more frames or bytes than its maxFrames or maxBytes limit before the response was committed.', fix: 'Commit the response sooner, or raise maxFrames or maxBytes.' },
  FCT_E502: { title: 'Proxy transport failed', status: 502, description: 'The HTTP client could not reach the target through the configured proxy: the proxy refused, failed authentication, or returned an error for CONNECT or the SOCKS handshake.', fix: 'Check the proxyUrl host, port and credentials, and that the proxy allows the target host.' },
  FCT_E503: { title: 'Single-flight call aborted', status: 499, description: 'A caller of singleFlight() aborted its signal before the shared call settled. Other callers of the same key keep waiting.', fix: 'Nothing to do if the abort was intended; otherwise pass a signal that lives as long as the caller needs the result.' },
  FCT_E504: { title: 'Invalid proxy URL', status: 400, description: 'A proxyUrl was malformed or used a scheme other than http, https, socks5 or socks5h.', fix: 'Pass a URL such as socks5h://user:pass@host:1080 or http://host:3128 without a path.' },
} as const satisfies Record<string, ErrorCodeInfo>

export type ErrorCode = keyof typeof ERROR_CODES

// ─────────────────────────────────────────────────────────────────────────────
// Resources
// ─────────────────────────────────────────────────────────────────────────────

/** Where the process reads its memory and CPU limits; `containerMemoryBytes()` and friends use it. */
export interface MemoryProbe {
  /** The cgroup memory limit in bytes, or `undefined` when unknown. */
  constrained(): number | undefined
  /** Physical memory in bytes. */
  total(): number
  /** The V8 heap size limit in bytes. */
  heap(): number
  /** CPUs this process may use. */
  cpus(): number
}

/** Public shape of a `StallWatchdog`: an abort signal that fires when `touch()` stops being called. */
export interface StallWatchdogLike extends Disposable {
  /** Aborts with `FCT_E138` once no progress was recorded for the stall timeout. */
  readonly signal: AbortSignal
  /** Records progress; `stage` names the step for the failure message. */
  touch(stage?: string): void
}

/** One failing field in a validation problem (RFC 9457 §3 example shape). */
export interface ValidationIssue {
  /** RFC 6901 JSON Pointer in URI-fragment form, prefixed with the input part: `#/body/email`. */
  readonly pointer: string
  readonly detail: string
}

/** RFC 9457 Problem Details object sent as `application/problem+json`. */
export interface ProblemDetails {
  /** `urn:factoria:error:<code>` for framework codes, otherwise `about:blank` or an app URI. */
  readonly type: string
  readonly title: string
  readonly status: number
  readonly detail?: string
  readonly instance?: string
  /** Extension: stable `FCT_E*` code. */
  readonly code?: string
  /** Extension: request id, also present in the logs. */
  readonly requestId?: string
  /** Extension: validation failures (422). */
  readonly errors?: readonly ValidationIssue[]
  readonly [extension: string]: unknown
}

export interface FactoriaErrorOptions {
  readonly cause?: unknown
  /** Overrides the status from ERROR_CODES. */
  readonly status?: number
  readonly issues?: readonly ValidationIssue[]
  /** Extra, non-sensitive data; included in logs, never in HTTP responses. */
  readonly meta?: Readonly<Record<string, unknown>>
  /** When true, `message` is safe to send to clients as Problem Details `detail`. */
  readonly expose?: boolean
}

// ─────────────────────────────────────────────────────────────────────────────
// Container and inject()
// ─────────────────────────────────────────────────────────────────────────────

/** String-keyed bindings; augment to type `container.make('key')` and `inject('key')`. */
export interface ContainerBindings {}

export type BindingKey = keyof ContainerBindings & string

/** A class usable as a token. Concrete zero-argument classes resolve without a binding. */
export type AbstractConstructor<T = unknown> = abstract new (...args: never) => T

/** A token that is not a class: use for interfaces and values. Implemented in `container.ts`. */
export interface InjectionTokenLike<T> {
  readonly description: string
  /** Phantom; never set at runtime. */
  readonly __type?: T
}

export type Token<T = unknown> = AbstractConstructor<T> | InjectionTokenLike<T>

export type AnyToken = Token<unknown> | BindingKey

export type TokenValue<K> = K extends BindingKey ? ContainerBindings[K] : K extends Token<infer T> ? T : never

export type Factory<T> = (container: Container) => T

export type Lifetime = 'singleton' | 'transient' | 'instance'

export interface BindingInfo {
  readonly token: string
  readonly lifetime: Lifetime
  /** Plugin or provider that registered it; `undefined` for implicit singletons and core bindings. */
  readonly owner: string | undefined
  readonly swapped: boolean
}

export interface Container {
  /** Bind a shared instance, created on first resolve. Without a factory, `new Token()` is used. */
  singleton<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  singleton<T>(token: Token<T>, factory?: Factory<T>): this
  /** Bind a service created on every resolve. */
  transient<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  transient<T>(token: Token<T>, factory?: Factory<T>): this
  /** Bind an existing value. Never disposed by the container. */
  instance<K extends BindingKey>(key: K, value: ContainerBindings[K]): this
  instance<T>(token: Token<T>, value: T): this
  /** Replace a binding (tests). Drops a cached instance; keeps the original lifetime. */
  swap<K extends BindingKey>(key: K, factory: Factory<ContainerBindings[K]>): this
  swap<T>(token: Token<T>, factory: Factory<T>): this
  /** Undo `swap()` for one token, or for all when called without arguments. */
  restore(token?: AnyToken): this
  make<K extends BindingKey>(key: K): ContainerBindings[K]
  make<T>(token: Token<T>): T
  has(token: AnyToken): boolean
  /** Run `fn` with this container as the `inject()` context (also across `await`). */
  run<R>(fn: () => R): R
  /** Eagerly resolve every explicit singleton binding; throws FCT_E001 / FCT_E002 / FCT_E003. */
  validate(): void
  /** Bindings for `fct about` and tests. */
  bindings(): readonly BindingInfo[]
  /** Dispose resolved services with dispose() or [Symbol.asyncDispose], in reverse creation order. */
  dispose(): Promise<void>
  [Symbol.asyncDispose](): Promise<void>
}

// ─────────────────────────────────────────────────────────────────────────────
// Request context. No request scope (ADR 0003).
// ─────────────────────────────────────────────────────────────────────────────

/** Per-request data stored in AsyncLocalStorage; augment with user, tenant, locale. */
export interface RequestContext {
  readonly requestId: string
  readonly startedAt: number
  traceId?: string
  locale?: string
  /** The HTTP context when the request came through `@factoria-js/http`. */
  http?: HttpContext
  /** Free-form per-request storage. */
  readonly locals: Map<string | symbol, unknown>
}

/**
 * The HTTP request context. Base fields live in core so plugins can augment it with
 * `declare module '@factoria-js/core' { interface HttpContext { audit: AuditLog } }`.
 */
export interface HttpContext {
  readonly request: Request
  readonly url: URL
  readonly method: string
  readonly headers: Headers
  /** Prototype-less. Narrowed per route by `@factoria-js/http`. */
  readonly params: Readonly<Record<string, string>>
  readonly query: Readonly<Record<string, string | string[]>>
  readonly body: unknown
  /** Aborted on client disconnect or request timeout. */
  readonly signal: AbortSignal
  readonly requestId: string
  readonly route: RouteInfo | undefined
  /**
   * The client address: the socket peer, or the first `X-Forwarded-For` hop when the peer is a
   * trusted proxy (`trustProxy`). `undefined` for in-process requests (`kernel.fetch`). Use it for
   * rate limits and audit logs; never trust `X-Forwarded-For` yourself.
   */
  readonly clientIp: string | undefined
  /** Prototype-less scratch space for middleware. */
  readonly state: Record<string, unknown>
}

export interface RouteInfo {
  readonly name: string | undefined
  readonly method: string
  readonly pattern: string
  /** Set from the route's `meta` option, frozen; absent when the route sets none. */
  readonly meta?: Readonly<Record<string, unknown>>
}

// ─────────────────────────────────────────────────────────────────────────────
// Hooks
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Hook name → argument tuple. For `filter` hooks the first argument is the filtered value.
 * Augmented by `@factoria-js/http` (http:*), and by future packages (db:*, view:*, job:*, ws:*, …).
 */
export interface Hooks {
  'app:booting': [app: AppContext]
  'app:booted': [app: AppContext]
  'app:ready': [app: AppContext]
  'app:terminating': [app: AppContext, reason: string]
  'command:before': [command: CommandInvocation]
  'command:after': [command: CommandInvocation, exitCode: number]
}

/** Hook name → value an `intercept` listener may return to short-circuit the flow. */
export interface HookResults {}

export type HookName = keyof Hooks & string
export type HookArgs<K extends HookName> = ArgsOf<Hooks[K]>
export type HookValue<K extends HookName> = HookArgs<K>[0]
export type HookResult<K extends HookName> = K extends keyof HookResults ? HookResults[K] : never

export type HookListener<K extends HookName> = (...args: HookArgs<K>) => void | Promise<void>
export type HookFilter<K extends HookName> = (...args: HookArgs<K>) => HookValue<K> | Promise<HookValue<K>>
export type HookInterceptor<K extends HookName> = (
  ...args: HookArgs<K>
) => HookResult<K> | undefined | Promise<HookResult<K> | undefined>

export type HookKind = 'on' | 'filter' | 'intercept'

export interface HookListenerInfo {
  readonly hook: string
  readonly kind: HookKind
  /** Plugin or provider that attached it; `undefined` for app code. */
  readonly owner: string | undefined
}

/** Emits hooks. All listeners run sequentially in registration order and are awaited. */
export interface HookEmitter {
  /** Run every `on` listener; return values are ignored. */
  emit<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<void>
  /** Pass the first argument through every `filter` listener and return the final value. */
  applyFilters<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookValue<K>>
  /** Run `intercept` listeners until one returns a value other than `undefined`. */
  runInterceptors<K extends HookName>(name: K, ...args: HookArgs<K>): Promise<HookResult<K> | undefined>
}

export interface HookRegistry extends HookEmitter {
  on<K extends HookName>(name: K, listener: HookListener<K>): Unsubscribe
  filter<K extends HookName>(name: K, listener: HookFilter<K>): Unsubscribe
  intercept<K extends HookName>(name: K, listener: HookInterceptor<K>): Unsubscribe
  listeners(name?: HookName): readonly HookListenerInfo[]
  /**
   * An emitter that only reaches listeners whose owner passes `allow`. Used for plugins
   * limited to a route group: listeners of route-scoped plugins fire only
   * for routes in groups that list them.
   */
  scoped(allow: (owner: string | undefined) => boolean): HookEmitter
}

// ─────────────────────────────────────────────────────────────────────────────
// Events
// ─────────────────────────────────────────────────────────────────────────────

/** Event name → payload. Augment to add app events; an unknown name is a `tsc` error. */
export interface Events {}

export type EventName = keyof Events & string
export type EventListener<K extends EventName> = (payload: Events[K]) => void | Promise<void>

export interface Emitter {
  on<K extends EventName>(event: K, listener: EventListener<K>): Unsubscribe
  once<K extends EventName>(event: K, listener: EventListener<K>): Unsubscribe
  off<K extends EventName>(event: K, listener: EventListener<K>): void
  /** Calls listeners sequentially and awaits each; rejects with the first error after all ran. */
  emit<K extends EventName>(event: K, payload: Events[K]): Promise<void>
  listenerCount(event: EventName): number
  clear(event?: EventName): void
}

// ─────────────────────────────────────────────────────────────────────────────
// Logger
// ─────────────────────────────────────────────────────────────────────────────

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal'

export interface LogFn {
  (message: string, fields?: Readonly<Record<string, unknown>>): void
  (fields: Readonly<Record<string, unknown>>, message?: string): void
}

export interface Logger {
  readonly level: LogLevel | 'silent'
  readonly trace: LogFn
  readonly debug: LogFn
  readonly info: LogFn
  readonly warn: LogFn
  readonly error: LogFn
  readonly fatal: LogFn
  isLevelEnabled(level: LogLevel): boolean
  child(bindings: Readonly<Record<string, unknown>>): Logger
}

export interface LogDestination {
  write(line: string): void
}

export interface LoggerOptions {
  readonly level?: LogLevel | 'silent'
  /**
   * Extra paths to redact. A bare key (`password`) is redacted at any depth, case-insensitively;
   * a dotted path (`user.ssn`) only at that path. Defaults always apply (see logger.ts).
   */
  readonly redact?: readonly string[]
  /** Defaults to `process.stdout`. One JSON object per line. */
  readonly destination?: LogDestination
  readonly bindings?: Readonly<Record<string, unknown>>
}

// ─────────────────────────────────────────────────────────────────────────────
// Env and config
// ─────────────────────────────────────────────────────────────────────────────

export type EnvParseResult<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly message: string }

export interface EnvRule<T> {
  readonly kind: string
  /** Secret values are never printed by `fct env:check` or error messages. */
  readonly secret: boolean
  /** One line for `.env.example`. */
  readonly description?: string
  /** Heading that `.env.example` puts the variable under. */
  readonly group?: string
  /** Set for rules declared `optional: true`. */
  readonly optional?: boolean
  /** Allowed values of an `enum` or `string({ choices })` rule. */
  readonly choices?: readonly string[]
  /** The declared default, written into `.env.example`. */
  readonly default?: T
  parse(raw: string | undefined, key: string): EnvParseResult<T>
}

export type EnvShape = Readonly<Record<string, EnvRule<unknown>>>

export type InferEnv<S extends EnvShape> = { readonly [K in keyof S]: S[K] extends EnvRule<infer T> ? T : never }

export interface EnvDefinition<S extends EnvShape = EnvShape> {
  readonly shape: S
}

export interface EnvIssue {
  readonly key: string
  readonly message: string
}

export interface LoadEnvOptions {
  /** Directory holding `.env` and `.env.[APP_ENV]`. */
  readonly rootDir: string
  /** Defaults to `processEnv.APP_ENV`, then `'local'`. */
  readonly appEnv?: string
  /** Defaults to `process.env`. Real environment variables win over files. */
  readonly processEnv?: Readonly<Record<string, string | undefined>>
  /** Read `.env` files. Default true. */
  readonly files?: boolean
}

/** Validated env values; augment with `InferEnv<typeof envDefinition>` to type `env('KEY')`. */
export interface EnvValues {}

/** The app config tree; augment to type `config('path')`. */
export interface Config {}

type ConfigLeaf = string | number | boolean | bigint | symbol | null | undefined | Date | RegExp | URL | ((...args: never) => unknown) | readonly unknown[]

/** Dotted paths of `T`, up to 6 levels deep. */
export type Paths<T, Depth extends readonly unknown[] = []> = Depth['length'] extends 6
  ? never
  : T extends ConfigLeaf
    ? never
    : { [K in keyof T & string]: T[K] extends ConfigLeaf ? K : K | `${K}.${Paths<T[K], [...Depth, 1]>}` }[keyof T & string]

export type PathValue<T, P extends string> = P extends `${infer Head}.${infer Rest}`
  ? Head extends keyof T
    ? PathValue<T[Head], Rest>
    : never
  : P extends keyof T
    ? T[P]
    : never

export type ConfigPath = Paths<Config>

export interface ConfigRepository {
  /** Typed read. A wrong path is a compile error. */
  get<P extends ConfigPath>(path: P): PathValue<Config, P>
  /** Untyped read for code that cannot see the app's `Config` augmentation (plugins). */
  raw(path: string): unknown
  has(path: string): boolean
  /** Deeply frozen, prototype-less copy of the whole tree. */
  all(): Readonly<Record<string, unknown>>
}

// ─────────────────────────────────────────────────────────────────────────────
// Hashing and encryption
// ─────────────────────────────────────────────────────────────────────────────

export interface Encrypter {
  /** AES-256-GCM with APP_KEY; `purpose` is bound as additional authenticated data. */
  encrypt(value: string | Uint8Array, purpose?: string): string
  /** Tries APP_KEY, then each APP_PREVIOUS_KEYS entry; throws FCT_E030. */
  decrypt(payload: string, purpose?: string): string
  decryptBytes(payload: string, purpose?: string): Uint8Array
  /**
   * Keyed indexes of `value` for equality search over encrypted data. One index per key, current key first
   * (APP_KEY, then each APP_PREVIOUS_KEYS entry), so a row written under an older key still matches. Each
   * index is HMAC-SHA256 under a sub-key derived with HKDF-SHA256 from that key (salt `factoria-blind-index`,
   * info `purpose`), base64url. The keys never leave the encrypter. Optional: encrypters built outside core may omit it.
   */
  blindIndexes?(value: string, purpose: string): readonly string[]
}

export interface HashOptions {
  /** KiB. Default 19456 (OWASP Argon2id minimum). */
  readonly memory: number
  /** Default 2. */
  readonly passes: number
  /** Default 1. */
  readonly parallelism: number
  /** Bytes. Default 32. */
  readonly tagLength: number
}

export interface VerifyResult {
  readonly valid: boolean
  /** New PHC string when the hash used other parameters and the password was valid. */
  readonly rehashed: string | undefined
}

export interface Hasher {
  /** Argon2id via `crypto.argon2`, returned as a PHC string. */
  make(password: string): Promise<string>
  /** Constant-time comparison. */
  verify(hash: string, password: string): Promise<boolean>
  needsRehash(hash: string): boolean
  /** `verify`, then rehash when parameters changed (used on login). */
  verifyAndRehash(hash: string, password: string): Promise<VerifyResult>
}

// ─────────────────────────────────────────────────────────────────────────────
// Extension points
// ─────────────────────────────────────────────────────────────────────────────

export type CheckResult =
  | { readonly status: 'pass'; readonly message?: string }
  | { readonly status: 'warn' | 'fail'; readonly message: string; readonly hint?: string }

export interface CheckContext {
  readonly app: AppContext
  /** `fct check --deploy`. */
  readonly deploy: boolean
}

/** A system check run by `fct check`. IDs are stable, e.g. `core.app_key`. */
export interface SystemCheck {
  readonly id: string
  readonly title: string
  /** Only runs with `--deploy`. */
  readonly deployOnly?: boolean
  run(context: CheckContext): CheckResult | Promise<CheckResult>
}

export type HealthStatus = 'ok' | 'degraded' | 'down'

export interface HealthCheck {
  readonly name: string
  run(signal: AbortSignal): Promise<{ readonly status: HealthStatus; readonly detail?: string }>
}

/** Minimal command shape known to core; `@factoria-js/console` commands satisfy it. */
export interface CommandLike {
  readonly name: string
  readonly description: string
}

export interface GeneratorLike {
  readonly name: string
  readonly description: string
}

/** What a command emits to `command:before` / `command:after`. */
export interface CommandInvocation {
  readonly name: string
  readonly argv: readonly string[]
}

/**
 * Extension point name → registration arguments. Core declares the points it owns;
 * `@factoria-js/http` adds `middleware`, `router`, `validator`, `httpDriver`, and later packages
 * add `dbDriver`, `cacheStore`, `queueDriver`, `mailTransport`, `storageDisk`, `template`.
 */
export interface ExtensionPoints {
  /** `extend.context('audit', ctx => audit)` → `ctx.audit`. Evaluated once per request, lazily. */
  context: [name: string, factory: (ctx: HttpContext) => unknown]
  command: [command: Lazy<CommandLike>]
  check: [check: Lazy<SystemCheck | readonly SystemCheck[]>]
  healthCheck: [check: Lazy<HealthCheck>]
  generator: [generator: Lazy<GeneratorLike>]
}

export type ExtensionPoint = keyof ExtensionPoints & string
export type ExtensionArgs<K extends ExtensionPoint> = ArgsOf<ExtensionPoints[K]>

/** `extend.*` as seen by plugins. */
export type Extend = { readonly [K in ExtensionPoint]: (...args: ExtensionArgs<K>) => void }

export interface ExtensionEntry<K extends ExtensionPoint> {
  readonly owner: string
  readonly args: ExtensionArgs<K>
}

export interface ExtensionRegistry {
  add<K extends ExtensionPoint>(point: K, owner: string, ...args: ExtensionArgs<K>): void
  get<K extends ExtensionPoint>(point: K): readonly ExtensionEntry<K>[]
  /** `extend.*` bound to one owner. */
  bind(owner: string): Extend
}

// ─────────────────────────────────────────────────────────────────────────────
// Plugins and providers
// ─────────────────────────────────────────────────────────────────────────────

export type AppEnvironment = 'local' | 'test' | 'staging' | 'production' | (string & {})

/** Process role controlling which in-process background loops start: `'web'` (default), `'worker'`, or `'task'`. */
export type AppRole = 'web' | 'worker' | 'task'

export interface AppInfo {
  readonly name: string
  readonly env: AppEnvironment
  readonly debug: boolean
  readonly rootDir: string
  readonly apiVersion: string
  /** Process role (`'web'`, `'worker'`, or `'task'`). Background web-process loops only run for `'web'`. */
  readonly role: AppRole
}

/** Everything a plugin may touch. Never framework internals. */
export interface PluginContext<C = unknown> {
  readonly container: Container
  readonly hooks: HookRegistry
  readonly extend: Extend
  /** Parsed by the plugin's config schema. */
  readonly config: C
  /** Child logger whose lines carry `plugin: <name>`. */
  readonly logger: Logger
  readonly app: AppInfo
}

export interface LifecycleHooks<Ctx> {
  /** Bind services only; resolving throws FCT_E004. */
  register?(context: Ctx): void
  boot?(context: Ctx): void | Promise<void>
  start?(context: Ctx): void | Promise<void>
  ready?(context: Ctx): void | Promise<void>
  /** Runs in reverse load order, each with a timeout. */
  shutdown?(context: Ctx): void | Promise<void>
}

export interface PluginRequirements {
  /** Semver range checked against FACTORIA_API_VERSION, e.g. `^1.0`. */
  readonly factoria?: string
  readonly plugins?: readonly string[]
}

export interface PluginDefinition<Input = undefined, C = Input> extends LifecycleHooks<PluginContext<C>> {
  readonly name: string
  readonly requires?: PluginRequirements
  /** Validates the options passed to the factory; its output becomes `context.config`. */
  readonly config?: StandardSchemaV1<Input, C>
}

export interface Plugin<C = unknown> {
  readonly kind: 'plugin'
  readonly name: string
  readonly requires: Required<PluginRequirements>
  readonly definition: PluginDefinition<unknown, C>
  /** Raw options given to the factory; validated at register time (FCT_E024). */
  readonly options: unknown
}

/** `definePlugin()` returns this factory: `audit({ table: 'x' })`. */
export type PluginFactory<Input, C> = ((options?: Input) => Plugin<C>) & { readonly pluginName: string }

export type PluginScope = 'global' | 'routes'

export interface PluginEntryOptions {
  readonly plugin: Plugin
  /** Load only in these environments. */
  readonly env?: readonly AppEnvironment[]
  /** `'routes'`: hooks fire only for route groups that list the plugin. Default `'global'`. */
  readonly scope?: PluginScope
}

export type PluginEntry = Plugin | PluginEntryOptions

export interface ProviderDefinition extends LifecycleHooks<AppContext> {
  readonly name: string
}

export interface Provider {
  readonly kind: 'provider'
  readonly name: string
  readonly definition: ProviderDefinition
}

export interface LoadedPluginInfo {
  readonly name: string
  readonly kind: 'plugin' | 'provider'
  readonly order: number
  readonly scope: PluginScope
  readonly requires: readonly string[]
  readonly hooks: readonly HookListenerInfo[]
  readonly extensions: readonly { readonly point: string; readonly detail: string }[]
  readonly bindings: readonly string[]
}

// ─────────────────────────────────────────────────────────────────────────────
// Application and lifecycle
// ─────────────────────────────────────────────────────────────────────────────

export type AppState = 'created' | 'registered' | 'booted' | 'started' | 'ready' | 'terminating' | 'terminated'

/** What providers receive, and what `fct` commands see. */
export interface AppContext extends AppInfo {
  readonly container: Container
  readonly hooks: HookRegistry
  readonly config: ConfigRepository
  readonly logger: Logger
  readonly events: Emitter
  readonly extensions: ExtensionRegistry
  readonly state: AppState
  readonly plugins: readonly LoadedPluginInfo[]
}

export interface ShutdownResult {
  /** 0 when every shutdown handler finished in time without throwing. */
  readonly exitCode: 0 | 1
  /** Names of plugins/providers cut off by the timeout. */
  readonly timedOut: readonly string[]
  readonly errors: readonly { readonly name: string; readonly error: unknown }[]
}

export interface Application extends AppContext {
  /** created → registered. Validates plugins (FCT_E020..24), env and runs every register(). */
  register(): Promise<void>
  /** registered → booted. Emits app:booting, runs boot(), validates the container graph, emits app:booted. */
  boot(): Promise<void>
  /** booted → started. */
  start(): Promise<void>
  /** started → ready. Emits app:ready. */
  ready(): Promise<void>
  /** register → boot → start → ready, skipping stages already done. */
  run(): Promise<void>
  /** Emits app:terminating, runs shutdown() in reverse order with the timeout, disposes the container. */
  shutdown(reason?: string): Promise<ShutdownResult>
  /** Install SIGTERM/SIGINT handlers that call shutdown() and then exit with its code. */
  handleSignals(options?: { readonly signals?: readonly NodeJS.Signals[]; readonly exit?: boolean }): Unsubscribe
}

/** `factoria.config.ts` default export. */
export interface FactoriaConfig {
  readonly name?: string
  /** A function receives the validated env (`env` must be set; otherwise it receives `{}`). */
  readonly plugins?: readonly PluginEntry[] | ((env: Readonly<Record<string, unknown>>) => readonly PluginEntry[])
  readonly providers?: readonly Provider[]
  /** App config tree; merged over files loaded from `config/*.ts`. */
  readonly config?: Readonly<Record<string, unknown>>
  readonly env?: EnvDefinition
  /** Per shutdown handler, ms. Default 10000. */
  readonly shutdownTimeout?: number
  readonly logger?: LoggerOptions
  /** Server entry run by `fct serve`. Default `bin/server.ts`. */
  readonly entry?: string
}

export interface CreateAppOptions extends FactoriaConfig {
  readonly rootDir?: string
  /** Defaults to env APP_ENV, then `NODE_ENV === 'production' ? 'production' : 'local'`. */
  readonly environment?: AppEnvironment
  /** Defaults to env APP_DEBUG, then `environment !== 'production'`. */
  readonly debug?: boolean
  readonly processEnv?: Readonly<Record<string, string | undefined>>
  /** A ready logger replaces `logger` options (tests). */
  readonly loggerInstance?: Logger
  /** Load `config/*.ts` from rootDir. Default true when rootDir is given. */
  readonly loadConfigDir?: boolean
  /** Process role: `'web'` (default), `'worker'`, or `'task'`. */
  readonly role?: AppRole
}
