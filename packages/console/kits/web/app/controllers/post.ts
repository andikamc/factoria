import { defineController, get, post } from '@factoria-js/http'
import { schema } from '@factoria-js/validator'
import { Post } from '../models/post.ts'
import { postInput } from '../validators/post.ts'

/** `My first post!` → `my-first-post`. A clash gets a suffix, so the slug stays unique. */
async function uniqueSlug(title: string): Promise<string> {
  const base = title.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'post'
  for (let attempt = 1; ; attempt++) {
    const slug = attempt === 1 ? base : `${base}-${attempt}`
    if ((await Post.query().where('slug', slug).count()) === 0) return slug
  }
}

const slugParam = schema.object({ slug: schema.string().regex(/^[a-z0-9-]+$/) })

/**
 * A resource controller: list, show, the create form and its submit. The pattern for any feature:
 * - each route names its input with a schema (`params`, `body`); the handler gets the parsed, typed value;
 * - pages render a view; a form submit redirects (303) so a refresh does not post again;
 * - routes that change data use the `csrf` middleware, and the form carries `@csrf`.
 * Route names are `posts.<key>` (`posts.index`, …).
 */
export const postsController = defineController('posts', {
  prefix: '/posts',
  routes: {
    index: get('/', async (ctx) => {
      const posts = await Post.query().apply(Post.published).orderBy('publishedAt', 'desc').get()
      return ctx.view.render('posts.index', { title: 'Posts', posts })
    }),

    create: get('/new', { use: ['csrf'] }, (ctx) => ctx.view.render('posts.create', { title: 'New post', old: {}, errors: {} })),

    // A browser form: invalid input re-renders the form with its messages and what was typed (422), instead of
    // the Problem Details JSON a `body:` schema would answer. An API route would use `{ body: postInput }`.
    store: post('/', { use: ['csrf'] }, async (ctx) => {
      const input = await ctx.request.formData()
      const fields = Object.fromEntries([...input.entries()].filter((entry): entry is [string, string] => typeof entry[1] === 'string'))
      const result = postInput.safeParse(fields)
      if (result.issues !== undefined) {
        const errors = Object.fromEntries(result.issues.map((issue) => [String(issue.path?.[0] ?? 'form'), issue.message]))
        return ctx.view.render('posts.create', { title: 'New post', old: fields, errors }, { status: 422 })
      }
      const created = await Post.create({
        title: result.value.title,
        body: result.value.body,
        slug: await uniqueSlug(result.value.title),
        publishedAt: result.value.publish ? Temporal.Now.instant() : null,
      })
      return ctx.response.redirect(`/posts/${created.slug}`, 303)
    }),

    show: get('/:slug', { params: slugParam }, async (ctx) => {
      const found = await Post.query().where('slug', ctx.params.slug).firstOrFail()
      return ctx.view.render('posts.show', { title: found.title, post: found })
    }),
  },
})
