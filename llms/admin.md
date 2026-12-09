# @factoria-js/admin

- **Version**: `1.2.0`
- **Directory**: `packages/admin`
- **Description**: Factoria admin panel: server-rendered list, show, create, edit and delete screens for ORM models, policy-checked and audited

## README

# @factoria-js/admin

Server-rendered admin panel for ORM models. Every model you register gets list, show, create, edit and delete screens. Every route needs a signed-in user and is checked against the resource's policy before any data is read or written. A resource without a policy rule denies the action.

Peers: `@factoria-js/core`, `@factoria-js/http`, `@factoria-js/orm`, `@factoria-js/auth`, `@factoria-js/security`, `@factoria-js/session`. No runtime dependencies of its own, no client bundle.

## Use

<!-- no-test -->
```ts
import { admin, resource } from '@factoria-js/admin'

admin({
  path: '/admin',
  resources: [
    resource(Post, {
      columns: ['id', 'title', 'status'],
      fields: ['title', 'body', 'status', 'published'],
      sortable: ['title', 'id'],
      searchable: ['title'],
      enums: { status: ['draft', 'live'] },
      policy: definePolicy({ viewAny: isStaff, view: isStaff, create: isStaff, update: isStaff, delete: isAdmin }),
    }),
  ],
})
```

The panel runs behind the `session`, `csrf` and `auth` middleware, so register those plugins in the app.

## Rules

- **Deny by default.** Policy actions are `viewAny`, `view`, `create`, `update`, `delete`. A missing rule is a 403; no signed-in user is a 401.
- **Allow lists.** Only `columns` are rendered and only `fields` can be written, even if more are posted.
- **Sort and paging.** Sorting by a column outside `sortable` is ignored; the page size is capped at 100.
- **CSRF.** Writes are `POST` with the CSRF token. Delete is `POST` only.
- **Audit.** Each create, update and delete adds a row to `factoria_admin_audit` with the user, resource, record id and the changed field names, never values.
- **HTML.** Every value is escaped. Inputs have labels and errors are linked with `aria-describedby`.

## Public entry point

`packages/admin/src/index.ts`

```ts
/** Public API of `@factoria-js/admin`. */
export type * from './contracts.ts'
export { DEFAULT_PER_PAGE, MAX_PER_PAGE } from './contracts.ts'
export { admin, resource } from './plugin.ts'
export { createAuditLog, DEFAULT_AUDIT_TABLE } from './audit.ts'
export type { AuditLog, AuditRecord } from './audit.ts'
```
