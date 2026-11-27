// Thin VS Code client for factoria-lsp. Build with `npx @vscode/vsce package` in this folder.
const path = require('node:path')
const { workspace } = require('vscode')
const { LanguageClient, TransportKind } = require('vscode-languageclient/node')

let client

function activate(context) {
  const configured = workspace.getConfiguration('factoria.lsp').get('command')
  const root = workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd()
  const command = configured || path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'factoria-lsp.cmd' : 'factoria-lsp')
  client = new LanguageClient(
    'factoria-templates',
    'Factoria templates',
    { run: { command, args: ['--stdio'], transport: TransportKind.stdio }, debug: { command, args: ['--stdio'], transport: TransportKind.stdio } },
    { documentSelector: [{ scheme: 'file', language: 'factoria-template' }], synchronize: { fileEvents: workspace.createFileSystemWatcher('**/*.tpl.html') } },
  )
  context.subscriptions.push(client)
  return client.start()
}

function deactivate() {
  return client?.stop()
}

module.exports = { activate, deactivate }
