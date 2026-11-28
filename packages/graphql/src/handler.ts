import type { HttpContext } from '@factoria-js/core'
import type { DocumentNode, ExecutionResult, GraphQLError, GraphQLFormattedError, SelectionSetNode } from 'graphql'
import { execute, getOperationAST, Kind, parse, specifiedRules, validate } from 'graphql'
import type { AnalysisLimits } from './analysis.ts'
import { limitsRule, newAnalysis, noIntrospectionRule } from './analysis.ts'
import type { GraphqlErrorCode, GraphqlOptions, RateLimitCounter } from './contracts.ts'
import { checkRateLimits } from './rate-limit.ts'

/** The request fields the handler reads; a route handler's context satisfies it. */
export type GraphqlRequestContext = Pick<HttpContext, 'request' | 'clientIp'>

export interface HandlerEnvironment {
  /** True when `app.env === 'local'`: introspection is allowed and details of unexpected errors are shown. */
  readonly local: boolean
  readonly counter: () => RateLimitCounter
}

interface Payload {
  readonly query?: unknown
  readonly operationName?: unknown
  readonly variables?: unknown
}

interface Outcome {
  readonly status: number
  readonly body: ExecutionResult
}

const JSON_TYPES = new Set(['application/json', 'application/graphql-response+json'])

function refusal(status: number, code: GraphqlErrorCode, message: string): Outcome {
  return { status, body: { errors: [{ message, extensions: { code } }] as unknown as readonly GraphQLError[] } }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Parses the query; a syntax error becomes a 400 outcome. */
function prepare(payload: unknown): { readonly document: DocumentNode; readonly payload: Payload } | Outcome {
  if (!isRecord(payload) || typeof payload['query'] !== 'string' || payload['query'] === '') {
    return refusal(400, 'BAD_REQUEST', 'A GraphQL request needs a non-empty "query" string')
  }
  try {
    return { document: parse(payload['query']), payload }
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Syntax error'
    return refusal(400, 'GRAPHQL_PARSE_FAILED', message)
  }
}

function isOutcome(value: ReturnType<typeof prepare>): value is Outcome {
  return 'status' in value
}

function respond(outcome: Outcome): Response {
  return new Response(JSON.stringify(outcome.body), { status: outcome.status, headers: { 'content-type': 'application/json; charset=utf-8' } })
}

/** Formats an error for the wire, always with `extensions.code`; unexpected resolver errors are masked outside local. */
function formatError(error: GraphQLError, fallback: GraphqlErrorCode | 'INTERNAL_SERVER_ERROR', local: boolean): GraphQLFormattedError {
  const given = error.extensions['code']
  const unexpected = error.originalError !== undefined && error.originalError !== null && !('extensions' in error.originalError)
  if (unexpected && !local) {
    return { message: 'Internal server error', ...(error.path === undefined ? {} : { path: error.path }), extensions: { code: 'INTERNAL_SERVER_ERROR' } }
  }
  return {
    message: error.message,
    ...(error.locations === undefined ? {} : { locations: error.locations }),
    ...(error.path === undefined ? {} : { path: error.path }),
    extensions: { ...error.extensions, code: typeof given === 'string' ? given : unexpected ? 'INTERNAL_SERVER_ERROR' : fallback },
  }
}

function formatAll(errors: readonly GraphQLError[], fallback: GraphqlErrorCode, local: boolean): ExecutionResult {
  return { errors: errors.map((error) => formatError(error, fallback, local)) as unknown as readonly GraphQLError[] }
}

/** Root fields (`Mutation.login`) of the chosen operation, expanding fragments, plus its name. */
function operationNames(options: GraphqlOptions, document: DocumentNode, operationName: string | undefined): Set<string> {
  const names = new Set<string>()
  const operation = getOperationAST(document, operationName)
  if (operation === null || operation === undefined) return names
  if (operation.name !== undefined) names.add(operation.name.value)
  const root =
    operation.operation === 'query'
      ? options.schema.getQueryType()
      : operation.operation === 'mutation'
        ? options.schema.getMutationType()
        : options.schema.getSubscriptionType()
  const rootName = root?.name ?? operation.operation
  const fragments = new Map<string, SelectionSetNode>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition.selectionSet)
  }
  const seen = new Set<string>()
  const visit = (set: SelectionSetNode): void => {
    for (const selection of set.selections) {
      if (selection.kind === Kind.FIELD) names.add(`${rootName}.${selection.name.value}`)
      else if (selection.kind === Kind.INLINE_FRAGMENT) visit(selection.selectionSet)
      else {
        const target = fragments.get(selection.name.value)
        if (target === undefined || seen.has(selection.name.value)) continue
        seen.add(selection.name.value)
        visit(target)
      }
    }
  }
  visit(operation.selectionSet)
  return names
}

export function createGraphqlHandler(options: GraphqlOptions, environment: HandlerEnvironment) {
  const limits: AnalysisLimits = {
    maxDepth: options.maxDepth ?? 10,
    maxCount: options.maxCount ?? 200,
    maxCost: options.maxCost ?? 1000,
    costs: options.costs ?? {},
    defaultCost: options.defaultCost ?? 1,
    listArguments: options.listArguments ?? ['first', 'limit'],
    defaultListSize: options.defaultListSize ?? 10,
  }
  const sensitive = new Set(options.sensitiveOperations ?? [])
  const maxBatch = options.maxBatchSize ?? 10
  const { local } = environment

  async function run(ctx: GraphqlRequestContext, document: DocumentNode, payload: Payload): Promise<Outcome> {
    const operationName = typeof payload.operationName === 'string' ? payload.operationName : undefined
    if (payload.variables !== undefined && payload.variables !== null && !isRecord(payload.variables)) {
      return refusal(400, 'BAD_REQUEST', 'variables must be a JSON object')
    }
    const variables: Record<string, unknown> = payload.variables ?? {}
    const analysis = newAnalysis()

    // Cheap pass first: limits (and introspection) are checked before the full rule set walks the document.
    const rules = local ? [limitsRule(options.schema, operationName, variables, limits, analysis)] : [limitsRule(options.schema, operationName, variables, limits, analysis), noIntrospectionRule]
    const limited = validate(options.schema, document, rules, { maxErrors: 5 })
    if (limited.length > 0) return { status: 400, body: formatAll(limited, 'GRAPHQL_VALIDATION_FAILED', local) }
    const invalid = validate(options.schema, document, specifiedRules, { maxErrors: 20 })
    if (invalid.length > 0) return { status: 400, body: formatAll(invalid, 'GRAPHQL_VALIDATION_FAILED', local) }

    if (options.rateLimits !== undefined) {
      const hit = await checkRateLimits(environment.counter(), options.rateLimits, analysis.types, ctx.clientIp)
      if (hit !== undefined) return refusal(429, 'RATE_LIMITED', `Rate limit for ${hit.type} exceeded: ${hit.limit} per ${hit.windowMs} ms`)
    }

    const result = await execute({
      schema: options.schema,
      document,
      variableValues: variables,
      ...(operationName === undefined ? {} : { operationName }),
      contextValue: options.context === undefined ? { http: ctx } : options.context(ctx as HttpContext),
    })
    if (result.errors === undefined) return { status: 200, body: result }
    return { status: 200, body: { ...result, errors: result.errors.map((error) => formatError(error, 'GRAPHQL_VALIDATION_FAILED', local)) as unknown as readonly GraphQLError[] } }
  }

  function isSensitive(document: DocumentNode, payload: Payload): boolean {
    if (sensitive.size === 0) return false
    const operationName = typeof payload.operationName === 'string' ? payload.operationName : undefined
    for (const name of operationNames(options, document, operationName)) if (sensitive.has(name)) return true
    return false
  }

  async function handle(ctx: GraphqlRequestContext): Promise<Response> {
    const type = (ctx.request.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? ''
    if (!JSON_TYPES.has(type)) return respond(refusal(415, 'BAD_REQUEST', 'Send the request as application/json'))
    let body: unknown
    try {
      body = JSON.parse(await ctx.request.text())
    } catch {
      return respond(refusal(400, 'BAD_REQUEST', 'The request body is not valid JSON'))
    }

    if (!Array.isArray(body)) {
      const prepared = prepare(body)
      if (isOutcome(prepared)) return respond(prepared)
      return respond(await run(ctx, prepared.document, prepared.payload))
    }

    if (options.batching === false) return respond(refusal(400, 'BATCHING_DISABLED', 'Batched requests are disabled'))
    if (body.length === 0) return respond(refusal(400, 'BAD_REQUEST', 'A batch needs at least one operation'))
    if (body.length > maxBatch) return respond(refusal(400, 'BATCHING_DISABLED', `A batch holds at most ${maxBatch} operations`))
    const prepared = body.map(prepare)
    for (const item of prepared) {
      if (!isOutcome(item) && isSensitive(item.document, item.payload)) {
        return respond(refusal(400, 'BATCHING_DISABLED', 'A sensitive operation cannot be sent in a batch'))
      }
    }
    const outcomes: Outcome[] = []
    for (const item of prepared) outcomes.push(isOutcome(item) ? item : await run(ctx, item.document, item.payload))
    return new Response(JSON.stringify(outcomes.map((outcome) => outcome.body)), {
      status: 200,
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  }

  return { handle }
}
