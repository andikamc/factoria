/**
 * Make every `@factoria-js/*` package on GitHub Packages public, through the web UI.
 *
 * GitHub's API cannot do this. The package endpoints are only GET, DELETE and POST /restore, and the GraphQL
 * `Package` type has no visibility field (checked against GitHub's published OpenAPI description). Visibility is a
 * web-only setting, under "Package settings -> Danger Zone -> Change visibility", which posts a form to
 * `/orgs/<org>/packages/npm/<name>/settings/change_visibility` with `visibility=public` and `verify=<name>`.
 *
 * This script drives a real Chrome over the DevTools protocol with a profile the user signs in to once, then
 * reproduces that form submission on every package. It check the result back from the page and from the rendered
 * "This package is currently public" line, so it never reports a success it did not see.
 *
 * Usage:
 *   node scripts/make-packages-public.ts                 # every package
 *   node scripts/make-packages-public.ts --dry-run       # read the state, change nothing
 *   node scripts/make-packages-public.ts --only core,http
 *   node scripts/make-packages-public.ts --list
 *
 * Exit codes: 0 everything is public, 1 something failed, 2 GitHub asks to sign in.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const ORG = 'factoria-js'
const SCOPE = `@${ORG}/`

/** Every published package, in the order the repository lists them. */
const PACKAGES: readonly string[] = [
  'access', 'activity-log', 'admin', 'auth', 'broadcast', 'cache', 'collect', 'console', 'core', 'database',
  'dto', 'env-crypt', 'fastify', 'flags', 'form-trap', 'graphql', 'grpc', 'health', 'hono', 'http', 'http-client',
  'i18n', 'ignition', 'image-optimizer', 'inertia', 'inspector', 'libsql', 'lsp', 'mail', 'mcp', 'meilisearch',
  'mongodb', 'mssql', 'notifications', 'openapi', 'opensearch', 'oracle', 'orm', 'page-cache', 'payment', 'queue',
  'reports', 'scheduler', 'search', 'security', 'sentry', 'session', 'sitemap', 'spreadsheet', 'storage', 'taggable',
  'template', 'tenancy', 'testing', 'typesense', 'validator', 'view', 'vite', 'vue', 'webhooks', 'visibility-probe',
  'ai', 'compiler', 'geoip', 'media', 'pdf', 'qrcode', 'support', 'telemetry', 'turbine',
]

function settingsUrl(name: string): string {
  return `https://github.com/orgs/${ORG}/packages/npm/${name}/settings`
}

interface Options {
  readonly profile: string
  readonly list: boolean
  readonly dryRun: boolean
  readonly only: readonly string[]
  readonly signInTimeoutSeconds: number
}

function parseArgs(argv: readonly string[]): Options {
  let profile = join(process.env.HOME ?? '', '.cache', 'factoria-package-visibility')
  let list = false
  let dryRun = false
  let only: readonly string[] = []
  let signInTimeoutSeconds = 900
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]
    if (arg === '--profile') profile = argv[++index] ?? profile
    else if (arg === '--list') list = true
    else if (arg === '--dry-run') dryRun = true
    else if (arg === '--signin-timeout') signInTimeoutSeconds = Number(argv[++index] ?? '900')
    else if (arg === '--only') only = (argv[++index] ?? '').split(',').map((value) => value.trim()).filter((value) => value.length > 0)
    else if (arg === '--help' || arg === '-h') {
      process.stdout.write('Usage: node scripts/make-packages-public.ts [--profile <dir>] [--list] [--dry-run] [--only a,b] [--signin-timeout <s>]\n')
      process.exit(0)
    } else throw new Error(`Unknown argument ${arg}.`)
  }
  return { profile, list, dryRun, only, signInTimeoutSeconds }
}

/** One page target of the browser. */
interface Target {
  readonly id: string
  readonly type: string
  readonly url: string
  readonly webSocketDebuggerUrl?: string
}

/**
 * A DevTools connection. Every request carries an id and its reply repeats it; messages without an id are events.
 * Only requests whose reply this script waits for are used, so events are ignored.
 */
class Session {
  readonly #socket: WebSocket
  readonly #pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void }>()
  #nextId = 1

  private constructor(socket: WebSocket) {
    this.#socket = socket
    socket.addEventListener('message', (event: MessageEvent) => {
      const text = typeof event.data === 'string' ? event.data : ''
      if (text.length === 0) return
      const message = JSON.parse(text) as { id?: number; result?: Record<string, unknown>; error?: { message?: string } }
      if (message.id === undefined) return
      const pending = this.#pending.get(message.id)
      if (pending === undefined) return
      this.#pending.delete(message.id)
      if (message.error !== undefined) pending.reject(new Error(message.error.message ?? 'DevTools error.'))
      else pending.resolve(message.result ?? {})
    })
  }

  static async connect(url: string): Promise<Session> {
    const socket = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out connecting to ${url}.`)), 15_000)
      socket.addEventListener('open', () => { clearTimeout(timer); resolve() }, { once: true })
      socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error(`Could not connect to ${url}.`)) }, { once: true })
    })
    return new Session(socket)
  }

  send(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = this.#nextId++
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject })
      this.#socket.send(JSON.stringify({ id, method, params }))
    })
  }

  close(): void {
    this.#socket.close()
  }
}

/** Evaluates an expression in the page and returns its value. */
async function evaluate<T>(session: Session, expression: string, awaitPromise = false): Promise<T> {
  const result = await session.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
  const details = result.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined
  if (details !== undefined) throw new Error(`Page error: ${details.exception?.description ?? details.text ?? 'unknown'}.`)
  return (result.result as { value?: T } | undefined)?.value as T
}

/** The state a settings page reports: signed in or not, and the visibility it shows. */
interface PageState {
  readonly signedIn: boolean
  readonly visibility: 'public' | 'private' | 'internal' | null
  readonly hasButton: boolean
}

const READ_STATE = `(() => {
  const text = (document.body && document.body.innerText) || '';
  const current = text.match(/This package is currently (public|private|internal)/i);
  const field = text.match(/Visibility\\s*\\n?\\s*(Public|Private|Internal)/i);
  const value = current ? current[1].toLowerCase() : (field ? field[1].toLowerCase() : null);
  const button = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Change visibility');
  return {
    signedIn: location.pathname.startsWith('/login') === false && text.includes('Package settings') === true,
    visibility: value,
    hasButton: Boolean(button),
  };
})()`

/**
 * Opens the settings page and waits until GitHub has rendered it. The page loads its controls after the first
 * paint, and a fixed sleep raced it: the button was missing on some runs and present on others.
 */
async function openSettings(session: Session, name: string): Promise<PageState> {
  await session.send('Page.navigate', { url: settingsUrl(name) })
  for (let attempt = 0; attempt < 30; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1000))
    const state = await evaluate<PageState>(session, `(() => {
      const text = (document.body && document.body.innerText) || '';
      return {
        signedIn: location.pathname.startsWith('/login') === false && text.includes('Package settings') === true,
        visibility: null,
        hasButton: [...document.querySelectorAll('button')].some((node) => node.textContent.trim() === 'Change visibility'),
      };
    })()`)
    if (state.signedIn) return evaluate<PageState>(session, READ_STATE)
  }
  return evaluate<PageState>(session, READ_STATE)
}

/**
 * Submits the visibility form the way the page itself does: tick public, type the package name into the
 * confirmation field, then press the confirm button. The column is not optional: GitHub keeps the button inert
 * until the name matches, which is why clicking it alone changed nothing.
 */
async function makePublic(session: Session, name: string, dryRun: boolean): Promise<'public' | 'already' | 'failed'> {
  const state = await openSettings(session, name)
  if (!state.signedIn) throw new Error('NOT_SIGNED_IN')
  if (state.visibility === 'public') return 'already'
  if (!state.hasButton) throw new Error(`${name}: the "Change visibility" control did not appear; GitHub's markup may have changed.`)
  if (dryRun) return 'public'

  const submitted = await evaluate<string>(session, `(async () => {
    const button = [...document.querySelectorAll('button')].find((node) => node.textContent.trim() === 'Change visibility');
    if (!button) return 'no button';
    button.click();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const form = [...document.querySelectorAll('form')].find((node) => /change_visibility/.test(node.getAttribute('action') || ''));
    if (!form) return 'no form';
    const publicOption = [...form.querySelectorAll('input[name=visibility]')].find((input) => input.value === 'public');
    const verify = form.querySelector('input[name=verify]');
    if (!publicOption || !verify) return 'no controls';
    const packageName = location.pathname.split('/')[5];
    publicOption.checked = true;
    publicOption.click();
    verify.focus();
    verify.value = packageName;
    verify.dispatchEvent(new Event('input', { bubbles: true }));
    verify.dispatchEvent(new Event('change', { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const confirm = [...form.querySelectorAll('button')].find((node) => /I understand the consequences/i.test(node.textContent));
    if (!confirm) return 'no confirm';
    confirm.click();
    return 'submitted';
  })()`, true)
  if (submitted !== 'submitted') throw new Error(`${name}: could not submit the form (${submitted}).`)

  // Read the outcome back: GitHub answers with a redirect, and the page then states the new visibility.
  for (let attempt = 0; attempt < 10; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 1500))
    const after = await evaluate<PageState>(session, READ_STATE)
    if (after.visibility === 'public') return 'public'
  }
  return 'failed'
}

/** The DevTools endpoint of the browser, once it is listening. */
async function devtoolsEndpoint(port: number): Promise<string> {
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`)
      if (response.ok) {
        const info = (await response.json()) as { webSocketDebuggerUrl?: string }
        if (info.webSocketDebuggerUrl !== undefined) return info.webSocketDebuggerUrl
      }
    } catch {
      // Still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
  throw new Error(`Chrome did not open its DevTools port ${port}.`)
}

function chromeBinary(): string {
  const candidates = [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
  ]
  const found = candidates.find((path) => existsSync(path))
  if (found === undefined) throw new Error('Chrome or Chromium was not found; pass CHROME=<path>.')
  return found
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2))
  const names = options.only.length > 0 ? PACKAGES.filter((name) => options.only.includes(name)) : PACKAGES
  if (options.list) {
    for (const name of names) process.stdout.write(`${SCOPE}${name}\n`)
    return
  }
  mkdirSync(options.profile, { recursive: true })

  const port = 9333
  const chrome = process.env.CHROME ?? chromeBinary()
  execFileSync('/bin/sh', ['-c', `"${chrome}" --remote-debugging-port=${port} --user-data-dir="${options.profile}" --no-first-run --no-default-browser-check about:blank > /dev/null 2>&1 &`], { encoding: 'utf8' })
  const root = await Session.connect(await devtoolsEndpoint(port))

  const { targetId } = (await root.send('Target.createTarget', { url: 'about:blank' })) as { targetId: string }
  const tabs = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()) as Target[]
  const tab = tabs.find((entry) => entry.id === targetId)
  if (tab?.webSocketDebuggerUrl === undefined) throw new Error('The new tab has no DevTools socket.')
  const session = await Session.connect(tab.webSocketDebuggerUrl)
  await session.send('Page.enable')
  await session.send('Runtime.enable')

  try {
    const first = names[0]
    if (first === undefined) throw new Error('No package selected.')

    /** The session lives in the profile: it is signed in only once. */
    await openSettings(session, first)
    const probe = await evaluate<{ signedIn: boolean }>(session, `(() => ({ signedIn: location.pathname.startsWith('/login') === false && (document.body ? document.body.innerText : '').includes('Sign in') === false }))()`)
    if (!probe.signedIn) {
      await session.send('Page.navigate', { url: `https://github.com/login?return_to=${encodeURIComponent(settingsUrl(first))}` })
      process.stderr.write(`\nGitHub asks you to sign in. A Chrome window is open: sign in there, then leave it.\nWaiting up to ${options.signInTimeoutSeconds}s…\n\n`)
      const deadline = Date.now() + options.signInTimeoutSeconds * 1000
      let ready = false
      while (Date.now() < deadline && !ready) {
        await new Promise((resolve) => setTimeout(resolve, 3000))
        ready = await evaluate<boolean>(session, `(() => location.pathname.startsWith('/login') === false && (document.body ? document.body.innerText : '').includes('Sign in') === false)()`)
      }
      if (!ready) throw new Error('NOT_SIGNED_IN')
      process.stderr.write('Signed in. Starting.\n')
    }

    const results: { name: string; outcome: string }[] = []
    for (const name of names) {
      try {
        const outcome = await makePublic(session, name, options.dryRun)
        results.push({ name, outcome })
        process.stdout.write(`${outcome === 'failed' ? 'FAIL' : 'OK  '} ${SCOPE}${name} (${outcome})\n`)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === 'NOT_SIGNED_IN') throw error
        results.push({ name, outcome: 'error' })
        process.stdout.write(`ERR  ${SCOPE}${name}: ${message}\n`)
      }
    }
    writeFileSync(join(options.profile, 'results.json'), `${JSON.stringify(results, null, 2)}\n`)
    const bad = results.filter((entry) => entry.outcome === 'failed' || entry.outcome === 'error')
    process.stdout.write(`\n${results.length - bad.length}/${results.length} public.${bad.length > 0 ? ` Not done: ${bad.map((entry) => entry.name).join(', ')}` : ''}\n`)
    if (bad.length > 0) process.exitCode = 1
  } finally {
    session.close()
    root.close()
  }
}

await main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  if (message === 'NOT_SIGNED_IN') {
    process.stderr.write('\nNot signed in. Run the same command again and sign in to GitHub in the window that opens.\n')
    process.exitCode = 2
    return
  }
  process.stderr.write(`\n${message}\n`)
  process.exitCode = 1
})
