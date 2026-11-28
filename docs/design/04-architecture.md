# 4. Architecture

```text
┌──────────────── Application (app/, config/, routes/, resources/) ────────────────────────┐
│ Console  │ fct: new · serve · make:* · add · migrate · db:seed · route:list · repl       │
│ View     │ ViewEngine ─ Template │ Inertia (+ Vue/React/Svelte client) │ Vue SSR │ Vite  │
│ Features │ Auth · Session · Security · Cache · Queue · Scheduler · Mail · Storage · i18n │
│ Data     │ ORM ─ Query Builder ─ Schema/Migration ─ DatabaseDriver (dialect+conn)        │
│ HTTP     │ Router · Middleware · Validator · HttpContext ─ HttpKernel ─ HttpDriver       │
│ Core     │ Container + inject() · Provider · Lifecycle · Config/Env · Events · Logger    │
└──────────────────────────────────────────────────────────────────────────────────────────┘
        HTTP drivers:  node (built-in) │ @factoria-js/fastify │ @factoria-js/hono │ third party
        DB drivers:    pg · mysql · sqlite (built-in) │ @factoria-js/mssql │ oracle │ libsql │ …
```
