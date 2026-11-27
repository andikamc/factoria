import type { EvaluationContext, EvaluationDetails, FlagClient, FlagProvider } from './contracts.ts'
import { evaluate } from './evaluate.ts'

/** Creates the evaluation client over any provider. Evaluation never throws: failures return the default with `reason: 'ERROR'`. */
export function createFlagClient(provider: FlagProvider, defaultContext: EvaluationContext = {}): FlagClient {
  const merge = (context: EvaluationContext | undefined): EvaluationContext => (context === undefined ? defaultContext : { ...defaultContext, ...context })
  const details = <T>(kind: 'boolean' | 'string' | 'number' | 'object') => (key: string, defaultValue: T, context?: EvaluationContext): Promise<EvaluationDetails<T>> =>
    evaluate(provider, kind, key, defaultValue, merge(context))
  const value = <T>(kind: 'boolean' | 'string' | 'number' | 'object') => async (key: string, defaultValue: T, context?: EvaluationContext): Promise<T> =>
    (await evaluate(provider, kind, key, defaultValue, merge(context))).value

  return {
    getBooleanValue: value<boolean>('boolean'),
    getStringValue: value<string>('string'),
    getNumberValue: value<number>('number'),
    getObjectValue: value<object>('object') as FlagClient['getObjectValue'],
    getBooleanDetails: details<boolean>('boolean'),
    getStringDetails: details<string>('string'),
    getNumberDetails: details<number>('number'),
    getObjectDetails: details<object>('object') as FlagClient['getObjectDetails'],
  }
}
