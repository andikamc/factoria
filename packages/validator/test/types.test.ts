/**
 * Compile-time assertions for the inferred types of `schema`. Nothing here runs; `tsc` is the test.
 */
import type { Infer, InferInput } from '../src/index.ts'
import { schema } from '../src/index.ts'

type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
type Expect<T extends true> = T

const user = schema.object({
  name: schema.string(),
  age: schema.number().optional(),
})

export type UserOutput = Expect<Equal<Infer<typeof user>, { name: string; age?: number | undefined }>>
export type UserInput = Expect<Equal<InferInput<typeof user>, { name: string; age?: number | undefined }>>

const profile = schema.object({
  nickname: schema.string().optional(),
  theme: schema.string().default('light'),
  tags: schema.array(schema.string()),
  role: schema.enum(['admin', 'user']),
  active: schema.coerceBoolean(),
  score: schema.coerceNumber(),
  meta: schema.record(schema.number()),
  id: schema.literal('fixed'),
})

export type ProfileOutput = Expect<
  Equal<
    Infer<typeof profile>,
    {
      nickname?: string | undefined
      theme: string
      tags: string[]
      role: 'admin' | 'user'
      active: boolean
      score: number
      meta: Record<string, number>
      id: 'fixed'
    }
  >
>

export type StringCase = Expect<Equal<Infer<ReturnType<typeof schema.string>>, string>>
export type NumberCase = Expect<Equal<Infer<ReturnType<typeof schema.number>>, number>>

const id = schema.union([schema.string(), schema.coerceNumber()])
export type UnionCase = Expect<Equal<Infer<typeof id>, string | number>>

const describedString = schema.string().min(2).describe('Name')
export type DescribedStringCase = Expect<Equal<Infer<typeof describedString>, string>>

const preprocessed = schema.preprocess((value) => (value === '' ? undefined : value), schema.string().optional())
export type PreprocessOutputCase = Expect<Equal<Infer<typeof preprocessed>, string | undefined>>
export type PreprocessInputCase = Expect<Equal<InferInput<typeof preprocessed>, unknown>>

const keyedRecord = schema.record(schema.enum(['a', 'b']), schema.number())
export type KeyedRecordCase = Expect<Equal<Infer<typeof keyedRecord>, Record<'a' | 'b', number>>>

const defaultedRange = schema.dateRange({ defaultDays: 7 })
export type DefaultedRangeInput = Expect<
  Equal<InferInput<typeof defaultedRange>, { from?: string | undefined; to?: string | undefined } | undefined>
>

// Negative case: the output is not the input type for a defaulted key.
export type NegativeCase = Expect<
  // @ts-expect-error — `theme` is required in the output, so `{}` is not assignable to it
  Equal<Infer<typeof profile>, {}>
>

// Never called: keeps the type assertions in the program without any runtime effect.
export function typeAssertionsOnly(): void {
  void user
  void profile
  void id
  void describedString
  void preprocessed
  void keyedRecord
  void defaultedRange
}
