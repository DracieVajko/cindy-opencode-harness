# Cindy ↔ OpenCode Integration

Cindy can use **OpenCode as its task execution engine**: the agent you already
have configured in OpenCode (providers, models, MCP servers, tools) becomes
available inside Cindy tasks, the same way Cindy uses the Pi coding harness.

This repository holds the integration:

| Folder | What it is |
|--------|------------|
| `cindy/opencode-harness/` | The Cindy plugin (ACP harness). Cindy starts it, it starts `opencode acp`, and ACP JSON-RPC is forwarded both ways. |
| `mcp/opencode-adapter/` | A standalone CLI adapter (`adapter.py`) with a Pi-harness-compatible interface (`--print`, `--mode json`, `--mode rpc`), backed by the `opencode` CLI. Useful outside Cindy. |

## How the Cindy plugin works

```
Cindy task ──► Cindy ──► plugin (node/opencode-acp.js) ──► `opencode acp` ──► OpenCode
                            ▲                                     │
                            └──────── ACP JSON-RPC (stdio) ◄───────┘
```

- **Harness entry** (`node/opencode-acp.js`): Cindy selects OpenCode as the
  engine for a task and starts this entry over stdio. It spawns
  `opencode acp` and pipes Cindy's ACP JSON-RPC to OpenCode and its responses
  back. The only change is that Go Plus / Go Teams model ids become `opencode-go`.
  Sessions, tools, permission prompts, MCP servers and model
  calls are all handled by OpenCode itself - the plugin does not reimplement
  them.
- **Plugin shell** (`main.js`, runs in Cindy's sandbox): on load it checks the
  OpenCode CLI, reads the model list and publishes engine availability and
  models to Cindy (`PUT /harnesses`). It also exposes two tools:
  `opencode_check` (installed? version, model count) and
  `opencode_list_models`.
- **Node worker** (`node/worker.cjs`): runs `opencode --version` and
  `opencode models`, groups models by provider and answers the plugin shell
  over JSON-RPC.
- **Sessions** are OpenCode sessions and live in OpenCode's own store
  (`~/.local/share/opencode`). Cindy drives them; it does not keep a parallel
  copy.

### Providers and models

**Every provider configured in OpenCode is available** - there is no
hardcoded allowlist, only a default picker filter. That includes:

- `opencode/*` - OpenCode free daily models,
- `opencode-go/*` - OpenCode Go / subscription models (including the
  nonstop-free ones). Go, Go Plus and Go Teams are plans over this single
  provider (same endpoint/catalog/credential, different server-side quota),
  so the picker also lists each Go model as `opencode-go-plus/*` and
  `opencode-go-teams/*`; the ACP entry maps those ids back to `opencode-go/*`
  before calling OpenCode,
- `openrouter/*`, `lmstudio/*`, `unsloth/*`, `omniroute/*` or anything else the
  user added.

The model list is read dynamically from OpenCode every time (the live model
catalog API for display names and real reasoning effort levels, falling back to
`opencode models`), so new or removed models appear without a plugin update.
The resident plugin shell
republishes it when Cindy opens the model picker (`harnesses-refresh-requested`),
polls once a minute in the background, and replaces the whole list so models
OpenCode no longer offers disappear from Cindy's picker.

The picker shows only the **OpenCode-branded providers by default**
(`opencode`, `opencode-go`, ...) so the list stays short. Everything else is one
variable away:

```powershell
$env:OPENCODE_HARNESS_PROVIDERS = "lmstudio,openrouter"   # add these providers
$env:OPENCODE_HARNESS_PROVIDERS = "all"                    # show every provider
```

### MCP servers, tools and config

The harness launches OpenCode with **your** normal configuration, so every MCP
server, agent, tool, permission rule and auth entry that OpenCode sees is also
available to Cindy tasks.

If you want Cindy tasks isolated from your personal OpenCode account/session
store instead, set:

```powershell
$env:OPENCODE_HARNESS_ISOLATE = "1"
```

Then the Cindy account directory passed by Cindy (`--cindy-account-dir`) is
used as `OPENCODE_CONFIG_DIR` and `XDG_DATA_HOME`. Default is off, because
isolation also hides your providers, auth and MCP servers.

## Installation

### Cindy plugin

1. Install the OpenCode CLI: `npm install -g @opencode/cli` (needs Node.js).
2. Get `opencode-harness-<version>.cindy`: from the
   [Releases page](https://github.com/DracieVajko/cindy-opencode-harness/releases)
   when a release is published, or build it with
   `python tools/package_plugin.py cindy/opencode-harness`, which writes it to `dist/`.
3. Import the file on Cindy's plugin page. Cindy 1.9.0 or newer is required.

There is no settings page: the options are the environment variables above, read
when Cindy starts.

### CLI adapter

```powershell
cd mcp/opencode-adapter
python adapter.py --print "Your prompt"
python adapter.py --mode json "Your prompt" > events.jsonl
python adapter.py --mode rpc
```

Put it on `PATH` with `.\install.ps1`.

## Troubleshooting

| Symptom | Cause / fix |
|---------|-------------|
| Harness shows "not installed" | The OpenCode CLI is missing or only visible in another account; install with `npm install -g @opencode/cli` |
| No models in the picker | `opencode models` fails or returns nothing - check `opencode auth login` and your provider config |
| A provider is missing | It is not configured in OpenCode, or `OPENCODE_HARNESS_PROVIDERS` filters it out |
| MCP tool missing in a task | The MCP server is not enabled in your OpenCode config (isolation off is required to see it) |

## Repository layout

```
CindyOpenCode/
├── cindy/opencode-harness/     # Cindy plugin
│   ├── ghost.json               # manifest (tools, harness, node worker)
│   ├── main.js                  # sandbox shell: status + tools
│   ├── node/
│   │   ├── find-opencode.cjs    # finds and starts the OpenCode CLI
│   │   ├── worker.cjs           # opencode CLI queries (models/tiers)
│   │   └── opencode-acp.js       # ACP entry: pipes Cindy <-> `opencode acp`
│   ├── assets/icon.png          # official OpenCode icon
│   └── *.cindy                  # packaged builds (gitignored)
├── tests/                       # node --test, with a fake OpenCode CLI
├── tools/package_plugin.py      # builds the .cindy file
├── mcp/opencode-adapter/        # standalone CLI adapter
└── README.md
```

## Tests

```bash
node --test
python mcp/opencode-adapter/test_adapter.py
```

Both use a fake OpenCode CLI, so no model is called.

## License

MIT. See [LICENSE](LICENSE).

The OpenCode name and icon (`cindy/opencode-harness/assets/icon.png`) belong to their
owners and are not covered by this license.
