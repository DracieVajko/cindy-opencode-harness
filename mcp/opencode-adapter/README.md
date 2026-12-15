# Cindy ↔ OpenCode harness adapter

An adapter that lets **Cindy** use the **OpenCode harness** (`opencode` CLI)
the same way Cindy uses the **Pi harness**: one-shot `print` mode, `json`
event-stream mode, and long-lived `rpc` mode over stdio. All model traffic
goes through OpenCode, so Cindy can call OpenCode's **free daily models**,
**OpenCode Go paid models**, OpenRouter models, and local GGUF models.

## Working project

`C:\Users\Randall\Downloads\PC_Commands\ai\cindy-opencode-adapter`

## Prerequisites

* Node.js (bundled with Cindy's machine already)
* OpenCode CLI:

```powershell
npm install -g @opencode/cli
opencode --version   # v2.5.1
```

Free daily models (`opencode/*-free`) work with no login. Paid OpenCode Go /
OpenRouter models need credentials: `opencode auth login <provider>`.

## Files

| File | Purpose |
|------|---------|
| `adapter.py` | The adapter CLI (Python 3) |
| `config.json` | Default model tiers + aliases (free daily / opencode-go / local) |
| `config.example.json` | Same, documented as an example |
| `install.ps1` | PowerShell setup: puts `opencode-cindy` on PATH via `C:\Users\Randall\bin` |

## Quick test

```powershell
cd C:\Users\Randall\Downloads\PC_Commands\ai\cindy-opencode-adapter
python adapter.py --list-models
python adapter.py --print "Say PING_OK"
python adapter.py --model opencode-go/qwen4-max --print "Say PONG"
```

Expected: the answer text on stdout, diagnostics (model, cost, tokens) on
stderr with `-v`. Free models show `cost=0`.

## Modes (Pi-harness-compatible)

| Flag | Behavior |
|------|----------|
| `--print "..."` (or plain piped run) | One prompt, final answer on stdout, then exit (like `pi --print`) |
| `--mode json "..."` | JSONL events on stdout (`session_header`, `text`, `agent_end`), then exit (like `pi --mode json`) |
| `--mode rpc` | Long-lived JSONL request/response on stdio (like `pi --mode rpc`) |
| No flags on a TTY | Interactive chat REPL (`/model`, `/list`, `/session`, `/quit`...) |

### Examples

```powershell
# Pipe a file as the prompt (like git diff | pi --print "...")
Get-Content review.txt | python adapter.py --print "Review this change:"

# Attach a file via Pi-style @ expansion
python adapter.py --print "Summarize @src/main.py"

# Pick an OpenCode Go (paid) model
python adapter.py -m opencode-go/qwen4-max --print "Explain this bug:"

# JSONL for tooling
python adapter.py --mode json "List the TODOs in this repo" > run.jsonl

# RPC: send {"type":"prompt","prompt":"..."} on stdin, get responses/events
echo '{"type":"prompt","prompt":"Say RPC_OK"}' | python adapter.py --mode rpc
```

### Model selection

`-m` accepts a full OpenCode id (`opencode-go/deepseek-v4.1-flash`), an alias
from `config.json` (`fd`, `free`, `go`), or a fuzzy match. Default model is
the free daily `opencode/nemotron-3.5-lightning-free` (cost $0).

Per-project config: drop a `.opencode-cindy/config.json` next to your code;
the adapter merges it over the bundled defaults.

### RPC protocol

Client → stdin (one JSON object per line):

```json
{"id":1,"type":"prompt","prompt":"Say hello","model":"opencode-go/qwen4-max"}
{"id":2,"type":"models","search":"qwen"}
{"type":"shutdown"}
```

Server → stdout: `{"id":1,"type":"response","ok":true,...}` followed by
`{"id":1,"type":"text","text":"..."}` chunks and `{"id":1,"type":"end",...}`.

## Install on PATH (so Cindy can call it like `pi`)

```powershell
.\install.ps1
```

This creates `C:\Users\Randall\bin\opencode-cindy.bat` (that folder is already
on your PATH) pointing at `adapter.py`. After that:

```powershell
opencode-cindy --print "Hello from Cindy via OpenCode"
```

Cindy can then invoke it through its normal command/tools flow exactly like
it invokes Pi (`pi --print ...`, `pi --mode json ...`, `pi --mode rpc`).

## Model tiers in config.json

* `free_daily` — OpenCode free daily models (`opencode/*-free`, `omniroute/*-free`). No key, $0 cost, daily limits apply.
* `opencode_go` — OpenCode Go paid models (`opencode-go/*`). Needs `opencode auth login`.
* `unlimited_free_local` — local GGUF models via `unsloth/*` (runs locally, unlimited).
* `openrouter` / `omniroute` — OpenRouter and auto-routing models.

## Notes

* Session ids come from OpenCode itself (they start with `ses...`); pass them
  with `--session` / `-s`. `-c` / `--continue` continues OpenCode's last
  session.
* `@path/to/file` in a prompt is expanded to the file's contents (Pi parity).
* `--thinking`, `--fork`, `--auto`, `--title`, `--archived` pass through to
  `opencode run`.
