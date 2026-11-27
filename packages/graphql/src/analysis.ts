import type {
  DocumentNode,
  FieldNode,
  FragmentDefinitionNode,
  GraphQLCompositeType,
  GraphQLField,
  GraphQLSchema,
  OperationDefinitionNode,
  SelectionSetNode,
  ValidationContext,
  ValidationRule,
} from 'graphql'
import {
  getNamedType,
  getNullableType,
  getOperationAST,
  GraphQLError,
  isCompositeType,
  isInterfaceType,
  isListType,
  isObjectType,
  Kind,
} from 'graphql'
import type { GraphqlErrorCode } from './contracts.ts'

export interface AnalysisLimits {
  readonly maxDepth: number
  readonly maxCount: number
  readonly maxCost: number
  readonly costs: Readonly<Record<string, number>>
  readonly defaultCost: number
  readonly listArguments: readonly string[]
  readonly defaultListSize: number
}

/** What a walk of one operation found. `exceeded` is set at the first limit that was crossed. */
export interface Analysis {
  count: number
  depth: number
  cost: number
  /** Object type names the operation touches: the root type and every field's return type. */
  readonly types: Set<string>
  exceeded: { readonly code: GraphqlErrorCode; readonly message: string } | undefined
}

export function newAnalysis(): Analysis {
  return { count: 0, depth: 0, cost: 0, types: new Set(), exceeded: undefined }
}

interface Walk {
  readonly schema: GraphQLSchema
  readonly limits: AnalysisLimits
  readonly fragments: ReadonlyMap<string, FragmentDefinitionNode>
  readonly variables: Readonly<Record<string, unknown>>
  readonly analysis: Analysis
  readonly inFragment: Set<string>
}

/**
 * Walks one operation, expanding fragments, and fills `analysis`. Stops at the first crossed limit,
 * so the work is bounded by `maxCount` even for fragment bombs.
 */
export function analyzeOperation(
  schema: GraphQLSchema,
  document: DocumentNode,
  operation: OperationDefinitionNode,
  variables: Readonly<Record<string, unknown>>,
  limits: AnalysisLimits,
  analysis: Analysis,
): void {
  const root = rootTypeFor(schema, operation)
  if (root === undefined) return
  const fragments = new Map<string, FragmentDefinitionNode>()
  for (const definition of document.definitions) {
    if (definition.kind === Kind.FRAGMENT_DEFINITION) fragments.set(definition.name.value, definition)
  }
  analysis.types.add(root.name)
  const walk: Walk = { schema, limits, fragments, variables, analysis, inFragment: new Set() }
  analysis.cost = walkSelections(walk, operation.selectionSet, root, 0)
  if (analysis.exceeded === undefined && analysis.cost > limits.maxCost) {
    analysis.exceeded = { code: 'COST_LIMIT', message: `Query cost ${analysis.cost} exceeds the limit of ${limits.maxCost}` }
  }
}

function rootTypeFor(schema: GraphQLSchema, operation: OperationDefinitionNode) {
  if (operation.operation === 'query') return schema.getQueryType() ?? undefined
  if (operation.operation === 'mutation') return schema.getMutationType() ?? undefined
  return schema.getSubscriptionType() ?? undefined
}

function walkSelections(walk: Walk, selectionSet: SelectionSetNode, parent: GraphQLCompositeType, depth: number): number {
  const { analysis, limits } = walk
  let cost = 0
  for (const selection of selectionSet.selections) {
    if (analysis.exceeded !== undefined) return cost
    if (selection.kind === Kind.FIELD) {
      if (selection.name.value.startsWith('__')) continue
      analysis.count += 1
      if (analysis.count > limits.maxCount) {
        analysis.exceeded = { code: 'COUNT_LIMIT', message: `Query selects more than the limit of ${limits.maxCount} fields` }
        return cost
      }
      const fieldDepth = depth + 1
      analysis.depth = Math.max(analysis.depth, fieldDepth)
      if (fieldDepth > limits.maxDepth) {
        analysis.exceeded = { code: 'DEPTH_LIMIT', message: `Query depth exceeds the limit of ${limits.maxDepth}` }
        return cost
      }
      const definition = isObjectType(parent) || isInterfaceType(parent) ? parent.getFields()[selection.name.value] : undefined
      if (definition === undefined) continue
      const named = getNamedType(definition.type)
      if (isObjectType(named)) analysis.types.add(named.name)
      const own = limits.costs[`${parent.name}.${selection.name.value}`] ?? limits.defaultCost
      const children =
        selection.selectionSet !== undefined && isCompositeType(named) ? walkSelections(walk, selection.selectionSet, named, fieldDepth) : 0
      cost += own + listMultiplier(walk, selection, definition) * children
    } else if (selection.kind === Kind.INLINE_FRAGMENT) {
      const condition = selection.typeCondition === undefined ? parent : walk.schema.getType(selection.typeCondition.name.value)
      if (condition === undefined || condition === null || !isCompositeType(condition)) continue
      if (isObjectType(condition)) analysis.types.add(condition.name)
      cost += walkSelections(walk, selection.selectionSet, condition, depth)
    } else {
      const name = selection.name.value
      const fragment = walk.fragments.get(name)
      if (fragment === undefined || walk.inFragment.has(name)) continue
      const condition = walk.schema.getType(fragment.typeCondition.name.value)
      if (condition === undefined || condition === null || !isCompositeType(condition)) continue
      if (isObjectType(condition)) analysis.types.add(condition.name)
      walk.inFragment.add(name)
      cost += walkSelections(walk, fragment.selectionSet, condition, depth)
      walk.inFragment.delete(name)
    }
  }
  return cost
}

/** The factor a list field multiplies its children's cost by: its `first`/`limit` argument, else the default size. */
function listMultiplier(walk: Walk, field: FieldNode, definition: GraphQLField<unknown, unknown>): number {
  for (const argument of field.arguments ?? []) {
    if (!walk.limits.listArguments.includes(argument.name.value)) continue
    const value = argument.value
    let size: unknown
    if (value.kind === Kind.INT) size = Number.parseInt(value.value, 10)
    else if (value.kind === Kind.VARIABLE) size = walk.variables[value.name.value]
    if (typeof size === 'number' && Number.isFinite(size)) return Math.max(1, size)
    return walk.limits.defaultListSize
  }
  return isListType(getNullableType(definition.type)) ? walk.limits.defaultListSize : 1
}

/**
 * Validation rule enforcing depth, count and cost for the operation that will run. It runs inside
 * graphql-js `validate`, so an over-limit query is refused before any resolver is called.
 */
export function limitsRule(
  schema: GraphQLSchema,
  operationName: string | undefined,
  variables: Readonly<Record<string, unknown>>,
  limits: AnalysisLimits,
  analysis: Analysis,
): ValidationRule {
  return (context: ValidationContext) => ({
    Document(document: DocumentNode) {
      const operation = getOperationAST(document, operationName)
      if (operation === null || operation === undefined) return
      analyzeOperation(schema, document, operation, variables, limits, analysis)
      if (analysis.exceeded !== undefined) {
        context.reportError(new GraphQLError(analysis.exceeded.message, { nodes: operation, extensions: { code: analysis.exceeded.code } }))
      }
    },
  })
}

/** Validation rule refusing `__schema` and `__type` (introspection) outside local development. */
export function noIntrospectionRule(context: ValidationContext) {
  return {
    Field(node: FieldNode) {
      if (node.name.value === '__schema' || node.name.value === '__type') {
        context.reportError(new GraphQLError('GraphQL introspection is disabled', { nodes: node, extensions: { code: 'INTROSPECTION_DISABLED' } }))
      }
    },
  }
}
