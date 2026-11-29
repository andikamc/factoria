<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to deploy with Docker

`fct build` writes a production build without any config baked in. The same image then runs in every environment, configured only through env vars.

```sh
fct build --docker   # dist/ + a multi-stage Dockerfile and .dockerignore
docker build -t my-app .
docker run --rm -p 3333:3333 \
  -e APP_ENV=production -e APP_KEY=base64:… \
  -e DB_CONNECTION=mysql -e DATABASE_URL=mysql://app:secret@db:3306/app \
  my-app
```

- **What the image holds.** `dist/`, `node_modules` and `package.json`, plus `resources/`, `public/` and `lang/` when the app has them, because views, static files and translations are read at run time. A `storage/` folder is created and owned by `node`, for the SQLite file, compiled views and logs. Files in `patches/` are applied to dependencies during the build.
- **Non-root.** The image runs as the `node` user, never root. `.env*` files are excluded from the build context, and so are `node_modules`, `dist`, `tests`, `coverage`, `storage`, `.git` and `.github`.
- **BuildKit.** The Dockerfile needs BuildKit, the default builder since Docker Engine 23, because it mounts the optional registry token as a build secret. Docker's legacy builder refuses it: `the --mount option requires BuildKit`. On a host that still uses the legacy builder, install the `docker buildx` plugin.
- **Node image.** The base image is `node:26-alpine`. Pass `--node-image <image>` to use another one, for example a mirror of it.
- **Check before you ship.** `fct build --docker --check` fails, naming each path, when the Dockerfile copies a file that is missing from the project or leaves out a `resources/`, `public/` or `lang/` folder the project has.
- **Your own Dockerfile.** `fct build --docker` never overwrites a Dockerfile. If the app has its own, copy `resources/`, `public/` and `lang/` into the runtime stage yourself, create `storage/` owned by `node`, and copy `patches/` into the build stage if you use pnpm patches. Delete the file to have `fct` write the generated one again.
- **Registry.** `@factoria-js/*` installs from GitHub Packages, which asks for a token even for a public package, so the build needs a GitHub token with `read:packages` as a build secret: `docker build --secret id=FACTORIA_NPM_TOKEN,src=token.txt …`. It reaches only the install step and is in no layer and not in the final image.
- **Checks before traffic.** Run `fct check --deploy` in the release step. It fails when `APP_KEY` is missing, when debug is on in production, or when a database connection does not answer.
- **Health.** Point the platform at `/health/live` (liveness) and `/health/ready` (readiness) from `@factoria-js/health`.
- **Graceful shutdown.** On `SIGTERM`, `/health/ready` turns 503 at once, so the load balancer stops sending traffic. New connections are refused, and in-flight requests finish within the shutdown timeout (default 10 s, inside Kubernetes' 30 s grace period). Then plugins shut down and connections close. Keep `terminationGracePeriodSeconds` above the app's shutdown timeout.
- **Migrations.** Run `fct migrate --force` as a one-off job before the new version takes traffic. Never run them from every replica on start. On PostgreSQL, unsafe operations are blocked.

## Running web and worker processes from the same image

Apps created with `fct new --queue` include `bin/worker.ts` alongside `bin/server.ts`. `fct build` compiles both into `dist/bin/server.js` and `dist/bin/worker.js`, so the same image serves both roles—only the container command changes.

- **Commands.** The generated `Dockerfile` defaults to `CMD ["node", "dist/bin/server.js"]` for the web process. Start the worker from the same image by overriding the command to `node dist/bin/worker.js` (for example `docker run … my-app node dist/bin/worker.js`, or `command: ["node", "dist/bin/worker.js"]` in Compose or Kubernetes). Give both containers the same `APP_*` and `DB_*` environment variables, pointed at a shared database rather than per-container SQLite files.
- **Probes (web vs worker).**
  - **Web (`dist/bin/server.js`):** `@factoria-js/health` serves `GET /health/live` (200 while the process runs, without touching the database) and `GET /health/ready` (runs the database and registered checks; returns 503 when checks fail or immediately once `app:terminating` fires on shutdown). The generated `Dockerfile` includes `HEALTHCHECK` against `/health/live`.
  - **Worker (`dist/bin/worker.js`):** `bin/worker.ts` calls `await app.run()` and `await runWorker(app)` without `createHttpServer()`, so it opens no HTTP port and does not serve `/health/live` or `/health/ready`. Do not attach HTTP probes to worker pods, and disable or override the Dockerfile's HTTP `HEALTHCHECK` on worker containers (for example `healthcheck: { disable: true }` in Compose). `runWorker()` resolves exit code `1` if the worker loop crashes or shutdown throws (`bin/worker.ts` sets `process.exitCode`), so container crash/restart policies restart failed workers.
- **Shutdown grace period and visibility timeout.** `runWorker(app)` catches `SIGTERM` and `SIGINT` and aborts its signal, so `queue.work()` stops taking new jobs and lets the **in-progress job finish** before calling `app.shutdown()` (default `shutdownTimeout` 10 s). Meanwhile, `@factoria-js/queue`'s database driver reserves each job for `visibilityMs` (default `300_000` ms, 5 minutes). If the platform sends `SIGKILL` before a running job finishes (such as Kubernetes' default 30 s `terminationGracePeriodSeconds` or Docker's 10 s stop timeout), the job stays locked until `visibilityMs` expires, then another worker re-reserves it and counts an extra attempt toward `retries`. Set the worker container's shutdown grace period (`terminationGracePeriodSeconds`, `stop_grace_period`, or `docker stop --time`) above `visibilityMs` (or your longest job's `timeoutMs` plus `shutdownTimeout`)—for example `> 300s` with the default `visibilityMs`, or lower `queue({ visibilityMs })` while keeping it above your longest job.

The deployment target itself (Kubernetes, plain containers, or VMs) is still open. Nothing above depends on that choice.
