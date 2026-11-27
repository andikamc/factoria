import { createHash } from 'node:crypto'
import type { OpenApiDocument, OpenApiHtmlResult, OpenApiOperation, RenderOpenApiHtmlOptions } from './contracts.ts'

function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029')
}

function sha256Source(content: string): string {
  return `'sha256-${createHash('sha256').update(content, 'utf8').digest('base64')}'`
}

const CSS = `
:root{color-scheme:light dark;--bg:#ffffff;--fg:#111827;--muted:#4b5563;--border:#e5e7eb;--card:#f9fafb;--code:#f3f4f6;--accent:#1d4ed8;--warn:#b45309;--warn-bg:#fef3c7}
@media (prefers-color-scheme:dark){:root{--bg:#0f172a;--fg:#f1f5f9;--muted:#94a3b8;--border:#334155;--card:#1e293b;--code:#0b1220;--accent:#60a5fa;--warn:#fbbf24;--warn-bg:#451a03}}
*{box-sizing:border-box}
body{margin:0;padding:2rem 1.25rem;font:14px/1.55 system-ui,-apple-system,sans-serif;background:var(--bg);color:var(--fg)}
main{max-width:68rem;margin:0 auto}
header{border-bottom:1px solid var(--border);padding-bottom:1rem;margin-bottom:1.25rem}
h1{margin:0 0 .35rem;font-size:1.65rem;display:flex;align-items:center;gap:.6rem;flex-wrap:wrap}
h2{margin:2rem 0 .75rem;font-size:1.15rem}
h3{margin:.85rem 0 .4rem;font-size:.92rem;color:var(--muted);text-transform:uppercase;letter-spacing:.03em}
p{margin:.35rem 0}
code,pre{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.86rem}
pre{background:var(--code);border:1px solid var(--border);border-radius:6px;padding:.75rem;overflow:auto;margin:.35rem 0}
.badge{display:inline-block;padding:.12rem .48rem;border-radius:4px;font-size:.75rem;font-weight:700;letter-spacing:.02em;border:1px solid var(--border)}
.method{color:#fff;border:0;min-width:4.2rem;text-align:center}
.m-get{background:#0284c7}.m-post{background:#16a34a}.m-put{background:#d97706}.m-patch{background:#7c3aed}.m-delete{background:#dc2626}.m-other{background:#475569}
.deprecated{background:var(--warn-bg);color:var(--warn);border-color:var(--warn)}
.controls{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin:1rem 0 1.25rem}
#op-filter{flex:1 1 16rem;padding:.5rem .7rem;border:1px solid var(--border);border-radius:6px;background:var(--bg);color:var(--fg);font:inherit}
.tag-btn{padding:.35rem .65rem;border:1px solid var(--border);border-radius:999px;background:var(--card);color:var(--fg);font:inherit;font-size:.82rem;cursor:pointer}
.tag-btn.active{background:var(--accent);color:#fff;border-color:var(--accent)}
.op{border:1px solid var(--border);border-radius:8px;background:var(--card);margin-bottom:.75rem;padding:.75rem 1rem}
.op-head{display:flex;align-items:center;gap:.65rem;flex-wrap:wrap;cursor:pointer;list-style:none}
.op-path{font-weight:600;font-size:.95rem}
.op-summary{color:var(--muted);margin-left:auto}
.op-id{font-size:.8rem;color:var(--muted)}
table{width:100%;border-collapse:collapse;margin:.4rem 0;font-size:.86rem}
th,td{text-align:left;padding:.4rem .5rem;border-bottom:1px solid var(--border);vertical-align:top}
th{color:var(--muted);font-weight:600}
.muted{color:var(--muted)}
.hidden{display:none}
`.trim()

const SCRIPT = `
(() => {
  const specEl = document.getElementById('spec');
  if (specEl) { try { JSON.parse(specEl.textContent || '{}'); } catch {} }
  const filter = document.getElementById('op-filter');
  const ops = Array.from(document.querySelectorAll('.op'));
  const tagBtns = Array.from(document.querySelectorAll('.tag-btn'));
  let activeTag = '';
  const apply = () => {
    const q = filter instanceof HTMLInputElement ? filter.value.trim().toLowerCase() : '';
    for (const op of ops) {
      const hay = (op.getAttribute('data-search') || '').toLowerCase();
      const tags = (op.getAttribute('data-tags') || '').split(',').filter(Boolean);
      const matchQuery = q === '' || hay.includes(q);
      const matchTag = activeTag === '' || tags.includes(activeTag);
      op.classList.toggle('hidden', !(matchQuery && matchTag));
    }
  };
  if (filter) filter.addEventListener('input', apply);
  for (const btn of tagBtns) {
    btn.addEventListener('click', () => {
      const next = btn.getAttribute('data-tag') || '';
      activeTag = activeTag === next ? '' : next;
      for (const b of tagBtns) b.classList.toggle('active', b.getAttribute('data-tag') === activeTag);
      apply();
    });
  }
})();
`.trim()

function methodClass(method: string): string {
  switch (method.toLowerCase()) {
    case 'get':
      return 'm-get'
    case 'post':
      return 'm-post'
    case 'put':
      return 'm-put'
    case 'patch':
      return 'm-patch'
    case 'delete':
      return 'm-delete'
    default:
      return 'm-other'
  }
}

function renderOperation(path: string, method: string, op: OpenApiOperation): string {
  const tags = op.tags ?? []
  const searchText = [method.toUpperCase(), path, op.operationId, op.summary ?? '', op.description ?? '', ...tags].join(' ')
  const paramsHtml =
    op.parameters === undefined || op.parameters.length === 0
      ? ''
      : `<h3>Parameters</h3><table><thead><tr><th>Name</th><th>In</th><th>Required</th><th>Schema</th></tr></thead><tbody>${op.parameters
          .map(
            (param) =>
              `<tr><td><code>${escapeHtml(param.name)}</code></td><td>${escapeHtml(param.in)}</td><td>${param.required ? 'yes' : 'no'}</td><td><code>${escapeHtml(JSON.stringify(param.schema))}</code></td></tr>`,
          )
          .join('')}</tbody></table>`
  const bodyHtml =
    op.requestBody === undefined
      ? ''
      : `<h3>Request Body (${op.requestBody.required ? 'required' : 'optional'})</h3>${
          op.requestBody.description === undefined ? '' : `<p>${escapeHtml(op.requestBody.description)}</p>`
        }${Object.entries(op.requestBody.content)
          .map(
            ([contentType, media]) =>
              `<p><code>${escapeHtml(contentType)}</code></p><pre>${escapeHtml(JSON.stringify(media.schema ?? {}, null, 2))}</pre>`,
          )
          .join('')}`
  const responsesHtml = `<h3>Responses</h3>${Object.entries(op.responses)
    .map(([status, response]) => {
      const desc = response.$ref !== undefined ? `Ref: ${response.$ref}` : (response.description ?? '')
      const mediaHtml =
        response.content === undefined
          ? ''
          : Object.entries(response.content)
              .map(
                ([contentType, media]) =>
                  `<p><code>${escapeHtml(contentType)}</code></p>${
                    media.schema === undefined ? '' : `<pre>${escapeHtml(JSON.stringify(media.schema, null, 2))}</pre>`
                  }`,
              )
              .join('')
      const headersHtml =
        response.headers === undefined
          ? ''
          : `<p class="muted">Headers: ${Object.keys(response.headers).map((h) => `<code>${escapeHtml(h)}</code>`).join(', ')}</p>`
      return `<p><span class="badge">${escapeHtml(status)}</span> ${escapeHtml(desc)}</p>${headersHtml}${mediaHtml}`
    })
    .join('')}`
  const securityHtml =
    op.security === undefined
      ? ''
      : `<p class="muted">Security: <code>${escapeHtml(JSON.stringify(op.security))}</code></p>`

  return `<details class="op" data-search="${escapeHtml(searchText)}" data-tags="${escapeHtml(tags.join(','))}">
<summary class="op-head">
  <span class="badge method ${methodClass(method)}">${escapeHtml(method.toUpperCase())}</span>
  <code class="op-path">${escapeHtml(path)}</code>
  <span class="op-id">${escapeHtml(op.operationId)}</span>
  ${op.deprecated ? '<span class="badge deprecated">deprecated</span>' : ''}
  ${op.summary === undefined ? '' : `<span class="op-summary">${escapeHtml(op.summary)}</span>`}
</summary>
${op.description === undefined ? '' : `<p>${escapeHtml(op.description)}</p>`}
${tags.length === 0 ? '' : `<p class="muted">Tags: ${tags.map((t) => `<span class="badge">${escapeHtml(t)}</span>`).join(' ')}</p>`}
${securityHtml}${paramsHtml}${bodyHtml}${responsesHtml}
</details>`
}

/**
 * Renders a self-contained, strict-CSP-compatible HTML API reference for `document`.
 * Returns the HTML together with the SHA-256 hashes for its inline `<style>` and `<script>`
 * blocks and a complete `Content-Security-Policy` header value.
 */
export function renderOpenApiHtml(document: OpenApiDocument, options?: RenderOpenApiHtmlOptions): OpenApiHtmlResult {
  const title = options?.title ?? document.info.title
  const serversHtml =
    document.servers === undefined || document.servers.length === 0
      ? ''
      : `<p class="muted">Servers: ${document.servers
          .map((server) => `<code>${escapeHtml(server.url)}</code>${server.description === undefined ? '' : ` (${escapeHtml(server.description)})`}`)
          .join(' · ')}</p>`
  const tagButtons = (document.tags ?? [])
    .map((tag) => `<button type="button" class="tag-btn" data-tag="${escapeHtml(tag.name)}"${tag.description === undefined ? '' : ` title="${escapeHtml(tag.description)}"`}>${escapeHtml(tag.name)}</button>`)
    .join('')
  const operationsHtml = Object.entries(document.paths)
    .flatMap(([path, ops]) => Object.entries(ops).map(([method, op]) => renderOperation(path, method, op)))
    .join('\n')

  const schemaEntries = Object.entries(document.components.schemas)
  const schemasHtml =
    schemaEntries.length === 0
      ? ''
      : `<h2>Schemas</h2>${schemaEntries
          .map(([name, schema]) => `<details class="op"><summary class="op-head"><code>${escapeHtml(name)}</code></summary><pre>${escapeHtml(JSON.stringify(schema, null, 2))}</pre></details>`)
          .join('\n')}`

  const schemeEntries = Object.entries(document.components.securitySchemes ?? {})
  const schemesHtml =
    schemeEntries.length === 0
      ? ''
      : `<h2>Security Schemes</h2>${schemeEntries
          .map(([name, scheme]) => `<details class="op"><summary class="op-head"><code>${escapeHtml(name)}</code><span class="op-id">${escapeHtml(scheme.type)}</span></summary><pre>${escapeHtml(JSON.stringify(scheme, null, 2))}</pre></details>`)
          .join('\n')}`

  const responseEntries = Object.entries(document.components.responses ?? {})
  const sharedResponsesHtml =
    responseEntries.length === 0
      ? ''
      : `<h2>Shared Responses</h2>${responseEntries
          .map(([name, resp]) => `<details class="op"><summary class="op-head"><code>${escapeHtml(name)}</code></summary><pre>${escapeHtml(JSON.stringify(resp, null, 2))}</pre></details>`)
          .join('\n')}`

  const styleHashes = [sha256Source(CSS)]
  const scriptHashes = [sha256Source(SCRIPT)]
  const csp = `default-src 'none'; style-src ${styleHashes.join(' ')}; script-src ${scriptHashes.join(' ')}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)} — API Reference</title>
<style>${CSS}</style></head>
<body><main>
<header>
  <h1>${escapeHtml(title)} <span class="badge">${escapeHtml(document.info.version)}</span></h1>
  ${document.info.description === undefined ? '' : `<p>${escapeHtml(document.info.description)}</p>`}
  ${serversHtml}
</header>
<div class="controls">
  <input id="op-filter" type="search" placeholder="Filter operations by path, method, tag, or id…" aria-label="Filter operations">
  ${tagButtons}
</div>
<section aria-label="Operations">
${operationsHtml || '<p class="muted">No operations documented.</p>'}
</section>
${schemasHtml}${schemesHtml}${sharedResponsesHtml}
</main>
<script id="spec" type="application/json">${escapeScriptJson(document)}</script>
<script>${SCRIPT}</script>
</body></html>
`

  return { html, styleHashes, scriptHashes, csp }
}
