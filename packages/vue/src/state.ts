/** The id of the `<script type="application/json">` that carries the page state to the browser. */
export const STATE_ELEMENT_ID = '__FCT_STATE__'

const ESCAPES: Readonly<Record<string, string>> = {
  '<': '\\u003c',
  '>': '\\u003e',
  '&': '\\u0026',
  '\u2028': '\\u2028',
  '\u2029': '\\u2029',
}

/**
 * JSON for a `<script type="application/json">` body. `<`, `>`, `&` and the two line separators are written
 * as `\uXXXX` escapes, so no value (`</script>`, `<!--`) can end the script element, and `JSON.parse`
 * gives back exactly the value that went in.
 */
export function serializeState(state: unknown): string {
  const json = JSON.stringify(state)
  if (json === undefined) throw new TypeError('The page state must be JSON-serializable.')
  return json.replace(/[<>&\u2028\u2029]/g, (char) => ESCAPES[char]!)
}

/** Reads what {@link serializeState} wrote: pass `document.getElementById('__FCT_STATE__').textContent`. */
export function parseState<T = unknown>(text: string): T {
  return JSON.parse(text) as T
}
