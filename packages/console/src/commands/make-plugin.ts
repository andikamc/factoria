import { existsSync, mkdirSync, writeFileSync } from '@factoria-js/support/fs'
import { dirname, resolve } from 'node:path'
import { FactoriaError } from '@factoria-js/core'
import { defineCommand } from '../command.ts'

/** One npm name segment: starts with a letter or digit; no `.`-only segments, so no `..` paths. */
function isNameSegment(segment: string): boolean {
  if (segment.length === 0 || segment.length > 214) return false
  const first = segment.charCodeAt(0)
  if (!((first >= 97 && first <= 122) || (first >= 48 && first <= 57))) return false
  for (const char of segment) {
    const code = char.charCodeAt(0)
    const ok = (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || char === '-' || char === '.' || char === '_'
    if (!ok) return false
  }
  return true
}

/** npm package name rules, so the name is also a safe folder name and string literal. */
export function isPackageName(name: string): boolean {
  const parts = name.split('/')
  if (parts.length === 1) return isNameSegment(name)
  if (parts.length !== 2 || !parts[0]!.startsWith('@')) return false
  return isNameSegment(parts[0]!.slice(1)) && isNameSegment(parts[1]!)
}

export const makePluginCommand = defineCommand('make:plugin', {
  description: 'Create a new Factoria plugin skeleton',
  args: [
    {
      name: 'name',
      description: 'Plugin package name (e.g. @acme/audit or audit)',
      required: true,
    },
  ],
  flags: {
    dir: {
      type: 'string',
      description: 'Target directory for the plugin (default ./plugins/<slug>)',
    },
  },
  run({ output, flags, args, cwd }) {
    const name = String(args.name ?? '').trim()
    if (!name) {
      throw new FactoriaError('FCT_E061', 'Missing required argument: <name>.')
    }
    if (!isPackageName(name)) {
      throw new FactoriaError(
        'FCT_E061',
        `Invalid plugin name "${name}". Use an npm package name: lowercase letters, digits, "-", "." and "_", optionally scoped as @scope/name.`,
      )
    }

    const slug = name.includes('/') ? name.split('/').pop()! : name
    const targetDir = flags.dir ? resolve(cwd, String(flags.dir)) : resolve(cwd, 'plugins', slug)

    const files = {
      packageJson: resolve(targetDir, 'package.json'),
      srcIndex: resolve(targetDir, 'src/index.ts'),
      testFile: resolve(targetDir, 'test/plugin.test.ts'),
      readme: resolve(targetDir, 'README.md'),
    }

    for (const [_, filePath] of Object.entries(files)) {
      if (existsSync(filePath)) {
        throw new FactoriaError('FCT_E061', `File already exists: "${filePath}". Refusing to overwrite.`)
      }
    }

    const packageJsonContent = JSON.stringify(
      {
        name,
        version: '0.0.0',
        type: 'module',
        exports: {
          '.': {
            types: './src/index.ts',
            default: './src/index.ts',
          },
        },
        publishConfig: {
          access: 'restricted',
        },
        peerDependencies: {
          '@factoria-js/core': '^1.0.0',
        },
        devDependencies: {
          '@factoria-js/testing': '^1.0.0',
        },
      },
      null,
      2,
    ) + '\n'

    const srcIndexContent = `import { definePlugin } from '@factoria-js/core'

export const pluginState = {
  hookFired: false,
}

export const plugin = definePlugin({
  name: ${JSON.stringify(name)},
  requires: { factoria: '^1.0' },
  register(_context) {
    // Register container bindings
  },
  boot({ hooks }) {
    hooks.on('app:ready', () => {
      pluginState.hookFired = true
    })
  },
})

export default plugin
`

    const testFileContent = `import { strict as assert } from 'node:assert'
import { describe, it } from 'node:test'
import { createTestApp } from '@factoria-js/testing'
import { plugin, pluginState } from '../src/index.ts'

describe(${JSON.stringify(name)}, () => {
  it('installs the plugin and fires its app:ready hook', async () => {
    await using testApp = await createTestApp({ plugins: [plugin()] })
    assert.equal(pluginState.hookFired, true)
    assert.equal(testApp.hooks.count('app:ready'), 1)
    assert.equal(testApp.app.plugins.some((loaded) => loaded.name === ${JSON.stringify(name)}), true)
  })
})
`

    const readmeContent = `# ${name}

A plugin for the Factoria framework.

## Installation

\`\`\`bash
fct add ${name}
\`\`\`

## Usage

\`\`\`ts
import { defineConfig } from '@factoria-js/core'
import plugin from '${name}'

export default defineConfig({
  plugins: [plugin()],
})
\`\`\`
`

    mkdirSync(dirname(files.packageJson), { recursive: true })
    mkdirSync(dirname(files.srcIndex), { recursive: true })
    mkdirSync(dirname(files.testFile), { recursive: true })
    mkdirSync(dirname(files.readme), { recursive: true })

    writeFileSync(files.packageJson, packageJsonContent, 'utf8')
    writeFileSync(files.srcIndex, srcIndexContent, 'utf8')
    writeFileSync(files.testFile, testFileContent, 'utf8')
    writeFileSync(files.readme, readmeContent, 'utf8')

    if (flags.json) {
      output.result({
        name,
        dir: targetDir,
        files: Object.values(files),
      })
      return 0
    }

    output.success(`Plugin skeleton created at ${targetDir}`)
    return 0
  },
})
