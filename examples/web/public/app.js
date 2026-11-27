// Two small behaviours, with no dependencies. Loaded by layouts/app.tpl.html with `defer`.
// (a) data-confirm="Text" on a form or button: ask before submitting; cancel when declined.
// (b) data-stream="/url" on an element: show each message of a Server-Sent Events stream as text;
//     the stream closes when the server sends an event named "done".

document.addEventListener('submit', (event) => {
  const form = event.target
  const text = form instanceof HTMLFormElement ? form.dataset.confirm : undefined
  if (text !== undefined && !confirm(text)) event.preventDefault()
})

document.addEventListener('click', (event) => {
  const button = event.target instanceof Element ? event.target.closest('button[data-confirm], input[type=submit][data-confirm]') : null
  if (button instanceof HTMLElement && button.dataset.confirm !== undefined && !confirm(button.dataset.confirm)) event.preventDefault()
})

for (const element of document.querySelectorAll('[data-stream]')) {
  if (!(element instanceof HTMLElement)) continue
  const source = new EventSource(element.dataset.stream)
  source.addEventListener('message', (event) => {
    element.textContent = event.data
  })
  source.addEventListener('done', () => source.close())
}
