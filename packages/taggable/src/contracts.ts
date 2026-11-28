/**
 * Public contracts of `@factoria-js/taggable`: tags stored in the database and attached to any subject.
 *
 * A *subject* is `{ type, id }` (a post, a product, a user), so no model class is needed. A *tag* has a name,
 * a slug made from it, an optional *type* (a group such as `topic` or `colour`) and an optional name per locale.
 * The slug is unique within a type: two names with the same slug in the same type are the same tag.
 */
declare module '@factoria-js/core' {
  interface ContainerBindings {
    /** The tagging service of `@factoria-js/taggable`. */
    tags: TagService
  }
}

/** Something that can be tagged: `{ type: 'post', id: 7 }`. Not tied to a model class. */
export interface Subject {
  /** What kind of thing it is, e.g. `post`. A letter, then letters, digits and `_ . : -`, at most 64 characters. */
  readonly type: string
  /** Its id; stored as text, so `7` and `'7'` are the same subject. At most 191 characters. */
  readonly id: string | number
}

/** A tag as stored. */
export interface Tag {
  /** Database id. */
  readonly id: number
  /** The display name, trimmed, 1 to 100 characters. */
  readonly name: string
  /** Lowercase ASCII-folded form of the name; unique within `type`. */
  readonly slug: string
  /** The group of the tag, or `null` for an untyped tag. */
  readonly type: string | null
  /** Names per locale (`{ id: 'Kucing', en: 'Cat' }`); empty when the tag has none. See `nameOf`. */
  readonly names: Readonly<Record<string, string>>
  /** Position within its type; lower comes first. New tags go last. */
  readonly sortOrder: number
  /** When the tag was created. */
  readonly createdAt: Temporal.Instant
}

/** A tag that is not stored yet, with names per locale. Used where a tag may be created. */
export interface TagDraft {
  /** The display name, 1 to 100 characters after trimming. */
  readonly name: string
  /** Names per locale; only used when the tag is created, an existing tag keeps its own. */
  readonly names?: Readonly<Record<string, string>>
}

/** What a call accepts as a tag: a name, a draft, or a tag you already hold (found by its id). */
export type TagInput = string | TagDraft | Pick<Tag, 'id'>

/** One tag or several. */
export type TagInputs = TagInput | readonly TagInput[]

/** Picks the type of the tags a call works with. */
export interface TagOptions {
  /**
   * The type that names are looked up and created in. Without it, names mean untyped tags. A tag object you pass
   * keeps its own type whatever this says.
   */
  readonly type?: string
}

/** Narrows a read to one type. */
export interface TagFilter {
  /** A type, or `null` for the untyped tags only. Without it, every type. */
  readonly type?: string | null
}

/** Options of `popular`. */
export interface PopularOptions extends TagFilter {
  /** How many tags to return, 1 to 1000. Default 10. */
  readonly limit?: number
}

/** A tag with the number of subjects it is attached to. */
export interface PopularTag extends Tag {
  /** How many subjects carry the tag. */
  readonly count: number
}

/**
 * The service bound as `'tags'`. A bad argument throws FCT_E042; a tag id that does not exist throws FCT_E073; a rename
 * that would take another tag's slug throws FCT_E083. Everything that writes is idempotent.
 */
export interface TagService {
  /** Finds the tag with this name's slug in the type, or creates it. A list gives a list, without duplicates. */
  findOrCreate(input: TagInput, options?: TagOptions): Promise<Tag>
  /** Finds or creates each tag. The result follows the order of `inputs` and holds each tag once. */
  findOrCreate(inputs: readonly TagInput[], options?: TagOptions): Promise<readonly Tag[]>

  /** Tags the subject with each of `tags`, creating the ones that do not exist. Already attached tags are left alone. Returns the tags. */
  attach(subject: Subject, tags: TagInputs, options?: TagOptions): Promise<readonly Tag[]>
  /** Takes the tags off the subject. Names that do not exist are ignored. Returns how many were removed. */
  detach(subject: Subject, tags: TagInputs, options?: TagOptions): Promise<number>
  /**
   * Makes the subject's tags of one type exactly `tags` (empty removes them all). Tags of other types stay. Without
   * `options.type` that type is the untyped tags. One transaction for the removal and the additions.
   */
  sync(subject: Subject, tags: TagInputs, options?: TagOptions): Promise<readonly Tag[]>
  /** The tags of the subject, by `sortOrder`, then name. Without `options.type` all types. */
  tagsOf(subject: Subject, options?: TagFilter): Promise<readonly Tag[]>

  /** Ids of the subjects of `subjectType` that carry at least one of the tags. Names that do not exist match nothing. */
  withAnyTags(subjectType: string, tags: TagInputs, options?: TagOptions): Promise<readonly string[]>
  /** Ids of the subjects of `subjectType` that carry every one of the tags. A name that does not exist makes it empty. */
  withAllTags(subjectType: string, tags: TagInputs, options?: TagOptions): Promise<readonly string[]>
  /**
   * Ids of the subjects of `subjectType` that carry none of the tags. Only subjects with at least one tag are
   * known to this package, so a subject without any tag is not listed.
   */
  withoutTags(subjectType: string, tags: TagInputs, options?: TagOptions): Promise<readonly string[]>

  /** The most used tags with their counts, most used first, then by name. Tags nothing carries are left out. */
  popular(options?: PopularOptions): Promise<readonly PopularTag[]>

  /** Gives the tag a new name and the slug that goes with it. A slug taken by another tag of its type is FCT_E083. */
  rename(tag: Pick<Tag, 'id'>, name: string): Promise<Tag>
  /** Sets the name of the tag in one locale (`id`, `en`, `pt-BR`). */
  translate(tag: Pick<Tag, 'id'>, locale: string, name: string): Promise<Tag>
  /** Deletes the tag and takes it off every subject. `false` when it did not exist. */
  delete(tag: Pick<Tag, 'id'>): Promise<boolean>
  /**
   * Puts the tags of one type (`null` for untyped) in the order of `orderedIds`, first. Tags of the type that are not
   * listed follow in their old order. An id that is not of that type is FCT_E073.
   */
  reorder(type: string | null, orderedIds: readonly number[]): Promise<void>
}
