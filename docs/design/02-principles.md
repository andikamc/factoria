# 2. Principles

1. **Convention first.** Folder structure and naming are fixed; `fct make:*` creates the files.
2. **Everything is replaceable through a contract.** Server, database, view, cache, queue, mail, and storage each have a *driver contract*. Official and third-party packages use the same contract.
3. **Install = enabled.** An integration is turned on with `fct add <name>`: install the package, register its provider, write its config.
4. **Runs directly on Node 26, typed without magic.** No decorators and no TypeScript syntax that needs transformation (`enum`, `namespace` with runtime code, parameter properties), so application `.ts` files are executed by Node without a build. DI goes through `inject()`; route and config types are generated.
5. **Same behavior on every driver.** Routing, middleware, validation, and errors always belong to Factoria; a driver is only transport. This is enforced by a *conformance test suite* every driver must pass.
