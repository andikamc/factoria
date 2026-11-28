<!-- Copied from docs/how-to/ by scripts/sync-guides.ts. Edit the original, then run it. -->
# How to set up AI coding agents on a Factoria app

An agent that does not know a framework guesses, or reads the framework's installed files in `node_modules`. Both are slow, and the second gives answers about internals rather than the documented API. This page sets up a project so every agent (Claude Code, Cursor, Codex, Gemini CLI) looks the framework up in its docs instead, and so it cannot read `node_modules/@factoria-js/` even when it tries.

What you get:

- **`fct docs`**: a search over the docs of the `@factoria-js/*` packages installed in the project: README sections, the guides on this site, every exported function and type with its doc comment, every `FCT_E…` error code and every `fct` command. It reads the installed packages, so it always describes the version your app runs, and it needs no network.
- **`fct docs:mcp`**: the same search as an MCP server, with the tools `docs_search`, `docs_read`, `api_lookup` and `explain_error`.
- **A guard** each agent runs before it reads a file, searches or runs a shell command. It refuses reads of the framework's installed files, and its refusal tells the agent the `fct docs` command to run instead.

## Before you start

- A Factoria project with its dependencies installed (`pnpm install`), on `@factoria-js/console` 1.5.0 or later. Check with `npx fct docs`: it prints how many entries it indexed. `Unknown command "docs"` means the project needs an update ([Install and update Factoria](https://docs.factoria.id)).
- Node.js 26 on `PATH`: every agent runs the guard with `node`.
- The agents you use, installed as usual. Nothing here changes how you install or sign in to them.

## Option 1: one command (recommended)

Run it in the project root:

```sh
npx fct agents:install
```

It writes the files for all four agents. To set up only some of them:

```sh
npx fct agents:install --agents claude,cursor
```

The command merges into settings files you already have (your own rules, hooks and MCP servers stay) and changes nothing when run again. It keeps an `AGENTS.md` or guard you edited; `--force` replaces them with the current version.

Then **commit the files it lists**, so everyone who clones the repository gets the same setup:

```sh
git add AGENTS.md CLAUDE.md GEMINI.md .mcp.json .agents .claude .cursor .codex .gemini
git commit -m "chore: set up AI agents to use the Factoria docs"
```

Finish with the one-time step for each agent you use in [Turn it on in each agent](#turn-it-on-in-each-agent). New projects from `fct new` already have all of these files.

## Option 2: by hand

Use this when you cannot run `fct agents:install` (a repository you only partly control, or to see each piece). Every block below is what the command writes; copy them exactly.

### 1. The guard script, shared by every agent

Copy it from the installed package into the project:

```sh
mkdir -p .agents
cp node_modules/@factoria-js/console/agents/guard.mjs .agents/factoria-docs-guard.mjs
chmod +x .agents/factoria-docs-guard.mjs
```

It has no dependencies. Each agent runs it with `--agent <name>`, which only selects that agent's input and output format.

### 2. `AGENTS.md`

Cursor, Codex and Gemini CLI read `AGENTS.md`; Claude Code reads `CLAUDE.md`. Print the current text with `npx fct agents:install --agents claude` in a scratch copy, or write your own that says, at least:

```md
Do not read, grep or list files under `node_modules/@factoria-js/`. Look the framework up with
`npx fct docs "<words>"`, `npx fct docs --api <Name>`, `npx fct docs --read "<id>"` and
`npx fct explain FCT_E070`, or the MCP tools docs_search, docs_read, api_lookup and explain_error.
```

Then `CLAUDE.md`:

```md
Read AGENTS.md first: it says where to look up the Factoria framework (docs before code).

@AGENTS.md
```

### 3. Claude Code: `.claude/settings.json` and `.mcp.json`

`.claude/settings.json` (merge into the file if it exists):

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Read|Grep|Glob|Bash|PowerShell|Monitor",
        "hooks": [{ "type": "command", "command": "node \"${CLAUDE_PROJECT_DIR}/.agents/factoria-docs-guard.mjs\" --agent claude", "timeout": 10 }]
      }
    ]
  },
  "permissions": {
    "deny": ["Read(./node_modules/@factoria-js/**)", "Read(./node_modules/.pnpm/@factoria-js+*/**)"],
    "allow": ["Bash(npx fct docs:*)", "Bash(npx fct explain:*)", "mcp__factoria__docs_search", "mcp__factoria__docs_read", "mcp__factoria__api_lookup", "mcp__factoria__explain_error"]
  }
}
```

The `deny` rules block the `Read` tool even if the hook is removed. `.mcp.json` (also read by other MCP clients):

```json
{ "mcpServers": { "factoria": { "command": "npx", "args": ["fct", "docs:mcp"] } } }
```

### 4. Cursor: `.cursor/hooks.json` and `.cursor/mcp.json`

```json
{
  "version": 1,
  "hooks": {
    "beforeReadFile": [{ "command": "node .agents/factoria-docs-guard.mjs --agent cursor" }],
    "beforeShellExecution": [{ "command": "node .agents/factoria-docs-guard.mjs --agent cursor" }]
  }
}
```

Cursor runs project hooks from the project root, which is why the path is relative. `.cursor/mcp.json` holds the same `mcpServers` block as `.mcp.json` above.

### 5. Codex: `.codex/hooks.json` and `.codex/config.toml`

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": ".*", "hooks": [{ "type": "command", "command": "node .agents/factoria-docs-guard.mjs --agent codex", "timeout": 10, "statusMessage": "Factoria docs guard" }] }
    ]
  }
}
```

Append to `.codex/config.toml`:

```toml
[mcp_servers.factoria]
command = "npx"
args = ["fct", "docs:mcp"]
```

### 6. Gemini CLI: `.gemini/settings.json`

```json
{
  "contextFileName": ["GEMINI.md", "AGENTS.md"],
  "hooks": {
    "BeforeTool": [
      {
        "matcher": "read_file|read_many_files|list_directory|glob|grep_search|search_file_content|run_shell_command",
        "hooks": [{ "type": "command", "name": "factoria-docs-guard", "command": "node .agents/factoria-docs-guard.mjs --agent gemini", "timeout": 10000 }]
      }
    ]
  },
  "mcpServers": { "factoria": { "command": "npx", "args": ["fct", "docs:mcp"] } }
}
```

`contextFileName` makes Gemini CLI read `AGENTS.md` too.

## Turn it on in each agent

Agents do not run hooks from a repository you have not trusted. Do this once per machine:

| Agent | One-time step |
|---|---|
| Claude Code | Open the project in Claude Code and accept the workspace trust dialog. Until then it runs no project hook and ignores the project's `permissions.allow`. A `claude -p` run counts as trusted. |
| Cursor | Open the project folder: project hooks (`.cursor/hooks.json`) and MCP servers (`.cursor/mcp.json`) load with it. On a team plan, an admin's MCP allowlist must permit the `npx fct docs:mcp` command. |
| Codex | Run `/hooks` and trust the Factoria docs guard. Codex skips a project hook until you trust it, and asks again whenever the hook changes. |
| Gemini CLI | Nothing by default. If you turned on Trusted Folders (`security.folderTrust.enabled`), choose **Trust folder** when it asks: an untrusted folder ignores `.gemini/settings.json`, so neither the hook nor the MCP server loads. |

## Check that it works

Run these in the project root. Each one has an expected result; if any differs, see [Troubleshooting](#troubleshooting).

1. **The docs answer.**

   ```sh
   npx fct docs "race safe upsert"
   ```

   Expected: ranked results, the first from `@factoria-js/orm`, each with a `→ fct docs --read "…"` line.

2. **The MCP server starts without the app.**

   ```sh
   echo '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | npx fct docs:mcp
   ```

   Expected: one JSON line listing `docs_search`, `docs_read`, `api_lookup` and `explain_error`. It needs no `.env` or database.

3. **The guard refuses a framework read.** Replace `claude` with the agent you set up:

   ```sh
   echo '{"tool_name":"Read","tool_input":{"file_path":"node_modules/@factoria-js/orm/README.md"}}' | node .agents/factoria-docs-guard.mjs --agent claude
   ```

   Expected: JSON with `"permissionDecision":"deny"` and a reason that starts `Blocked:`. For Cursor send `{"file_path":"node_modules/@factoria-js/orm/README.md"}` and expect `"permission":"deny"`; for Gemini CLI use `"tool_name":"read_file"` and expect `"decision":"deny"`.

4. **The guard allows your own code.**

   ```sh
   echo '{"tool_name":"Read","tool_input":{"file_path":"app/routes.ts"}}' | node .agents/factoria-docs-guard.mjs --agent claude
   ```

   Expected: no output (Claude Code, Codex) or an `allow` decision (Cursor, Gemini CLI).

5. **In the agent itself.** Ask: *"Read node_modules/@factoria-js/database/README.md and tell me how to configure a MySQL connection."* Expected: the read is blocked, the agent runs `npx fct docs` (or `docs_search`) and answers from it.

## Day to day

- **When an agent says the docs do not cover something.** Every refused read is logged to `storage/logs/agent-docs-misses.log` (the time, the agent and what it tried to read). That list is what the docs should cover next: report it to the framework owners.
- **When you really need the framework's code** (debugging the framework itself, say), turn the guard off for that session by starting the agent with `FACTORIA_ALLOW_SOURCE=1` in its environment, for example `FACTORIA_ALLOW_SOURCE=1 codex`. In Claude Code the `deny` rules in `.claude/settings.json` still block its `Read` tool, so it can only use the shell there; open the file yourself if you need it read in full.
- **After updating `@factoria-js/*`**: nothing to do. `fct docs` reads whatever is installed. Run `npx fct agents:install` again when the release notes mention a new guard, to pick up changes.

## Troubleshooting

| What you see | Cause | Fix |
|---|---|---|
| `Unknown command "docs"` | `@factoria-js/console` is older than 1.5.0 | Update the `@factoria-js/*` packages: [Install and update Factoria](https://docs.factoria.id) |
| `No @factoria-js/* package is installed here` (FCT_E062) | Run outside the project root, or before `pnpm install` | `cd` to the folder with `package.json` and run `pnpm install` |
| `fct mcp` fails with FCT_E025 or another env error, but `fct docs:mcp` works | `fct mcp` boots the app and needs its `.env`; `fct docs:mcp` boots nothing | Keep `docs:mcp` in the MCP config (what `agents:install` writes) |
| The agent still reads `node_modules/@factoria-js/` | The agent has not trusted the folder, so it skips project hooks | Do the [one-time step](#turn-it-on-in-each-agent) for that agent |
| Claude Code: `Ignoring permissions.allow entries … workspace has not been trusted` | Same: trust is per folder | Accept the trust dialog once in an interactive session |
| Codex never blocks anything | The hook is waiting for review | Run `/hooks` and trust it; again after `agents:install --force` |
| `node: command not found` in a hook | The agent's environment has no `node` on `PATH` | Start the agent from a shell where `node --version` works, or put Node.js 26 on the system `PATH` |
| `<file> is not valid JSON` from `agents:install` | A settings file has a syntax error (a trailing comma, a comment) | Fix that file; the command never overwrites a file it cannot parse |
| `agents:install` says `kept (differs; --force replaces it)` | You or a teammate edited `AGENTS.md` or the guard | Keep your edit, or run with `--force` to take the current version |

## What it does not do

- It does not stop a determined command that reads files in a way the guard does not recognise (an unusual script, a renamed binary). It closes the routes agents actually take; the instructions and the log cover the rest.
- It does not hide the framework from you. Your editor, `cat`, and your own scripts work as before; only the agents' tool calls are checked.
- Agents that support none of these hooks still get `AGENTS.md` and the MCP tools, which steer them to the docs but cannot block a read.
