/**
 * Public API of `@factoria-js/template`: `.tpl.html` templates compiled to ES modules.
 */
export { compileTemplate } from './codegen.ts'
export { createTemplateEngine, TEMPLATE_EXTENSION } from './engine.ts'
export type { TemplateEngine, TemplateEngineOptions } from './engine.ts'
export { template } from './plugin.ts'
export type { TemplateOptions } from './plugin.ts'
export { escapeHtml, SafeString } from './runtime.ts'
