// OpenCode Harness plugin — node/opencode-acp.js
//
// Cindy starts this entry with raw stdio when a task uses the OpenCode engine.
// It runs `opencode acp` and forwards ACP JSON-RPC both ways; the only change it
// makes is mapping the Go Plus / Go Teams plan ids back to `opencode-go`.

const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const { findOpenCode, startOpenCode, stopOpenCode } = require('./find-opencode.cjs');

// ---- arguments added by Cindy ----
const argv = process.argv.slice(2);
const isRemoteWorkspace = argv.includes('--cindy-remote-workspace');

const accountDirIdx = argv.indexOf('--cindy-account-dir');
let accountDir = null;
if (accountDirIdx !== -1 && accountDirIdx + 1 < argv.length) {
  accountDir = argv[accountDirIdx + 1];
}

// ---- environment ----
const env = { ...process.env };

// OpenCode account/session isolation (like CLAUDE_CONFIG_DIR / CODEX_HOME).
// Cindy passes --cindy-account-dir, but by default we do NOT isolate: the user's
// own OpenCode config (providers, MCP servers, auth, models) must stay available
// so the harness has full OpenCode functionality. Set OPENCODE_HARNESS_ISOLATE=1
// to run OpenCode against the Cindy account directory instead.
const isolate = process.env.OPENCODE_HARNESS_ISOLATE === '1';
if (accountDir && isolate) {
  env.OPENCODE_CONFIG_DIR = accountDir;
  env.XDG_DATA_HOME = accountDir;
}

// ---- working directory: an empty one for a remote workspace, so that OpenCode
// does not pick up the home or project folder of this computer ----
let tempDir = null;
let cwd = undefined;
if (isRemoteWorkspace) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-cindy-'));
  cwd = tempDir;
}

function quit(code) {
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(code);
}

// ---- start `opencode acp` ----
const bin = findOpenCode();
if (!bin) {
  console.error('[opencode-acp] OpenCode CLI is not installed. Run: npm install -g @opencode/cli');
  quit(1);
}
const agent = startOpenCode(bin, ['acp'], { cwd, env });

// Cindy stdin -> OpenCode stdin (ACP JSON-RPC, newline-delimited JSON).
// Go Plus / Go Teams are plan aliases of the single OpenCode provider
// `opencode-go` (same endpoint/catalog/credential, different server-side
// quota). main.js publishes picker models under the alias provider ids
// `opencode-go-plus/*` and `opencode-go-teams/*`, which `opencode acp`
// does not know, so rewrite those ids back to `opencode-go` before
// forwarding. ACP carries the selected model in `value` fields (config
// options in session/new, session/set_config_option) as well as in
// `model*` / `provider*` fields, so matching is by value shape, not key:
// a string that is exactly an alias provider or starts with `<alias>/` is
// a model reference. Prompt/content text (`text` blocks) is left alone.
// Non-JSON lines pass through unchanged.
const GO_ALIAS_PROVIDERS = ['opencode-go-plus', 'opencode-go-teams'];

function rewriteGoAlias(value, key) {
  const lowerKey = String(key || '').toLowerCase();
  if (lowerKey === 'text' || lowerKey === 'prompt') return value;
  if (GO_ALIAS_PROVIDERS.includes(value)) return 'opencode-go';
  for (const alias of GO_ALIAS_PROVIDERS) {
    if (value.startsWith(`${alias}/`)) return `opencode-go/${value.slice(alias.length + 1)}`;
  }
  return value;
}

function rewriteModelIds(node, key) {
  if (Array.isArray(node)) return node.map((item) => rewriteModelIds(item, key));
  if (node && typeof node === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(node)) out[k] = rewriteModelIds(v, k);
    return out;
  }
  return typeof node === 'string' ? rewriteGoAlias(node, key) : node;
}

function transformLine(line) {
  if (!line.trim()) return line;
  try {
    return JSON.stringify(rewriteModelIds(JSON.parse(line), ''));
  } catch {
    return line;
  }
}

// Decode incrementally so a multi-byte character split across chunks is
// not corrupted, and honour backpressure instead of buffering unboundedly.
const stdinDecoder = new StringDecoder('utf8');

function writeToAgent(text) {
  if (!agent.stdin.write(text)) {
    process.stdin.pause();
    agent.stdin.once('drain', () => process.stdin.resume());
  }
}

let stdinBuffer = '';
process.stdin.on('data', (chunk) => {
  stdinBuffer += stdinDecoder.write(chunk);
  let idx;
  while ((idx = stdinBuffer.indexOf('\n')) !== -1) {
    writeToAgent(transformLine(stdinBuffer.slice(0, idx)) + '\n');
    stdinBuffer = stdinBuffer.slice(idx + 1);
  }
});
process.stdin.on('end', () => {
  stdinBuffer += stdinDecoder.end();
  if (stdinBuffer) writeToAgent(transformLine(stdinBuffer));
  stdinBuffer = '';
  agent.stdin.end();
});

// A write after OpenCode has gone ends in `close` below, not in a crash here.
agent.stdin.on('error', () => {});

// OpenCode stdout -> Cindy stdout (ACP JSON-RPC), logs -> stderr
agent.stdout.pipe(process.stdout);
agent.stderr.pipe(process.stderr);

agent.on('error', (err) => {
  console.error(`[opencode-acp] ${bin} acp failed: ${err.message}`);
  quit(1);
});

// `close` comes after OpenCode's output has ended (`exit` can come before). The
// empty write waits until Cindy has been handed the last response.
agent.on('close', (code) => {
  process.stdout.write('', () => quit(code ?? 1));
});

// When this entry is stopped, OpenCode stops too.
for (const signal of ['SIGTERM', 'SIGINT']) {
  process.on(signal, () => {
    stopOpenCode(agent);
    quit(1);
  });
}
