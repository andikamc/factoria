#!/usr/bin/env node
// `factoria-lsp --stdio`: the template language server for editors.
import { serveLanguageServer } from './server.ts'

await serveLanguageServer()
