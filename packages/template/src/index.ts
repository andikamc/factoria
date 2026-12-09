/**
 * Public API of `@factoria-js/template`: `.tpl.html` templates compiled to ES modules.
 */
export { COMPILER_VERSION, compileTemplate, compileTemplateAst } from './codegen.ts'
export type { Expr } from './expression.ts'
export { createTemplateEngine, TEMPLATE_EXTENSION } from './engine.ts'
export type { CompiledViewEntry, TemplateEngine, TemplateEngineOptions, ViewsManifest } from './engine.ts'
export { TemplateSyntaxError } from './lexer.ts'
export { parseTemplate } from './parser.ts'
export type { Node, Template } from './parser.ts'
export { template } from './plugin.ts'
export type { TemplateOptions } from './plugin.ts'
export { escapeHtml, SafeString } from './runtime.ts'
