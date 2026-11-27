import type { ModelCtor, ModelQuery, PruneRule } from './contracts.ts'

/** Declares which rows of a model to delete when the scheduled prune job runs. */
export function prunable<M extends ModelCtor>(model: M, query: (query: ModelQuery<M>) => ModelQuery<M>, options: { readonly force?: boolean } = {}): PruneRule<M> {
  return Object.freeze({ model, query, ...(options.force === undefined ? {} : { force: options.force }) })
}

/**
 * Deletes every row matched by each rule. Pruning is permanent by default, also for soft-deleting
 * models (`force: false` soft-deletes instead). Returns the number of rows deleted per table.
 *
 * Run it from the scheduler, e.g. `schedule.call('model:prune', () => pruneModels(rules)).daily()`.
 */
export async function pruneModels(rules: readonly PruneRule[]): Promise<Record<string, number>> {
  const deleted: Record<string, number> = {}
  for (const rule of rules) {
    const query = rule.query((rule.model as unknown as { query(): ModelQuery<ModelCtor> }).query()) as unknown as {
      withTrashed(): { forceDelete(): Promise<number> }
      delete(): Promise<number>
    }
    const count = rule.force === false ? await query.delete() : await query.withTrashed().forceDelete()
    const table = rule.model.definition.table
    deleted[table] = (deleted[table] ?? 0) + count
  }
  return deleted
}
