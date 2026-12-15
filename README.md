# Cindy ↔ OpenCode Integration

Single GitHub repository for the Cindy ↔ OpenCode integration. Two parts:

| Folder | Purpose |
|--------|---------|
| `cindy/opencode-harness/` | Cindy plugin (ACP harness) — wraps OpenCode CLI as a Cindy task execution engine via ACP protocol. |
| `mcp/opencode-adapter/` | Standalone CLI adapter — Pi-harness-compatible CLI (`--print`, `--mode json`, `--mode rpc`) backed by the `opencode` CLI. |

## Models — OpenCode native providers only

Only OpenCode's own providers are exposed. Third-party providers aggregated by
OpenCode (`openrouter/*`, `unsloth/*`, etc.) are **intentionally excluded**.

| Tier | Prefix | Description |
|------|--------|-------------|
| `opencode` | `opencode/*` | OpenCode free daily models — cost $0, no login |
| `opencode_go` | `opencode-go/*` | OpenCode Go paid models — requires `opencode auth login` |
| `omniroute` | `omniroute/*` | OpenCode auto-routing models |

Model lists are fetched **dynamically** from `opencode models` at runtime — they
always reflect the current OpenCode catalog, including new free and paid models
as they are added or removed.

## Installation

### Cindy Plugin (`cindy/opencode-harness`)

Install into Cindy via the plugin system. Provides the `opencode` ACP harness so
Cindy can route tasks through OpenCode's models.

### CLI Adapter (`mcp/opencode-adapter`)

Run standalone:

```powershell
python adapter.py --print "Your prompt"
python adapter.py --mode json "Your prompt" > events.jsonl
python adapter.py --mode rpc
```

Install on PATH:

```powershell
.\install.ps1
```

## Repository structure

```
cindy-opencode-integration/
├── cindy/
│   └── opencode-harness/       # Cindy plugin (ghost.json, main.js, node/)
│       ├── ghost.json
│       ├── main.js
│       ├── node/
│       │   ├── worker.cjs
│       │   └── opencode-acp.js
│       ├── assets/icon.png
│       └── *.cindy
├── mcp/
│   └── opencode-adapter/       # CLI adapter
│       ├── adapter.py
│       ├── config.json
│       ├── install.ps1
│       └── README.md
├── README.md
└── .gitignore
```
