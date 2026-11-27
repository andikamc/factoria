# 9. View

The `@factoria/view` contract is `ViewEngine.render(name, data)`, called through `ctx.view.render(...)`. The active engine depends on the installed package.

| Option | Package | Result |
|---|---|---|
| Template | `@factoria/template` (+ `@factoria/vite`) | Server-rendered, like Blade |
| Template + Inertia | `@factoria/inertia` + the official Inertia client (Vue/React/Svelte) | SPA with server-side routing, root template from `@factoria/template`, optional SSR |
| Vue | `@factoria/vue` | `.vue` pages rendered on the server (`vue/server-renderer`) and hydrated, without Inertia |

## Template engine (`@factoria/template`)

```blade
{{-- resources/views/users/index.tpl.html --}}
@extends('layouts.app')

@section('content')
  <h1>{{ title }}</h1>
  @forelse(users as user)
    <x-user-card :user="user" />
  @empty
    <p>No users yet.</p>
  @endforelse
@endsection
```

- `{{ }}` is escaped automatically, `{!! !!}` is raw; expressions are plain JavaScript.
- Layouts, sections, includes, `<x-*>` components with slots, `@csrf`, `@vite`, `@inertia`.
- Compiled to `.js` modules (never through `eval` or `new Function`) and cached; recompiled on file change in development.

## Inertia

```ts
return ctx.inertia.render('Users/Index', { users })
```
