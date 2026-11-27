/** A self-contained page for local development: a textarea, a Run button and the JSON response. No external assets. */
export function graphiqlPage(path: string): string {
  const endpoint = JSON.stringify(path).replaceAll('<', '\\u003c')
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>GraphiQL (local)</title>
<style>body{font-family:system-ui,sans-serif;margin:1rem}textarea,pre{width:100%;box-sizing:border-box;min-height:12rem;font-family:ui-monospace,monospace}</style>
</head>
<body>
<h1>GraphiQL <small>local only</small></h1>
<textarea id="query">{ __typename }</textarea>
<p><button id="run">Run</button></p>
<pre id="out"></pre>
<script>
document.getElementById('run').addEventListener('click', async () => {
  const response = await fetch(${endpoint}, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ query: document.getElementById('query').value }),
  })
  document.getElementById('out').textContent = JSON.stringify(await response.json(), null, 2)
})
</script>
</body>
</html>
`
}
