// OpenCode Harness plugin — node/opencode-acp.js
//
// Cindy 在任务里选了 OpenCode 引擎后，以「原样 stdio」模式启动此入口。
// 入口 spawn `opencode acp`，把 Cindy 的 ACP JSON-RPC 原样转发给 OpenCode，
// 把 OpenCode 的响应原样返回给 Cindy。
//
// 参见 Cindy 插件手册 §4.6.4「提供任务执行引擎(harnesses)」入口进程章节。

const { spawn } = require('node:child_process');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');

// 候选按优先级排序：先用 PATH 里的，再用用户 npm 全局目录，最后退回到裸命令名。
// 不要硬coding 某个用户的具体路径，确保在非作者机器上也能启动 ACP。
const OPENCODE_CANDIDATES = [
  'opencode.cmd',
  'opencode',
  path.join(process.env.APPDATA || '', 'npm', 'opencode.cmd'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'npm', 'opencode.cmd'),
];

// 带路径的文件需实际存在；裸命令名需在 PATH 中查找
function candidateExists(bin) {
  if (bin.includes(path.sep) || bin.includes('/')) {
    try {
      return fs.existsSync(bin) && fs.statSync(bin).isFile();
    } catch {
      return false;
    }
  }
  return whichInPath(bin);
}

function whichInPath(cmd) {
  const pathEnv = process.env.PATH || '';
  const dirs = pathEnv.split(path.delimiter);
  const exts = process.platform === 'win32' ? ['', '.cmd', '.exe'] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const full = path.join(dir, cmd + ext);
      try {
        if (fs.existsSync(full) && fs.statSync(full).isFile()) {
          return true;
        }
      } catch {}
    }
  }
  return false;
}

function findOpenCodeBin() {
  for (const bin of OPENCODE_CANDIDATES) {
    if (candidateExists(bin)) {
      return bin;
    }
  }
  return OPENCODE_CANDIDATES[0];
}

const OPENCODE_BIN = findOpenCodeBin();
const useShell = process.platform === 'win32';

// ---- 解析 Cindy 注入的启动参数 ----
const argv = process.argv.slice(2);
const isRemoteWorkspace = argv.includes('--cindy-remote-workspace');

const accountDirIdx = argv.indexOf('--cindy-account-dir');
let accountDir = null;
if (accountDirIdx !== -1 && accountDirIdx + 1 < argv.length) {
  accountDir = argv[accountDirIdx + 1];
}

// ---- 环境变量 ----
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

// ---- 工作目录（远程工作区时用空目录，避免碰到用户主目录/项目目录）----
let tempDir = null;
let cwd = undefined;
if (isRemoteWorkspace) {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-cindy-'));
  cwd = tempDir;
}

let stdoutEnded = false;
let processExited = false;

function maybeExit() {
  if (processExited || !stdoutEnded) return;
  processExited = true;
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(0);
}

// ---- 启动 opencode acp ----
let agent;
try {
  agent = spawn(OPENCODE_BIN, ['acp'], {
    stdio: ['pipe', 'pipe', 'pipe'],
    cwd,
    env,
    shell: useShell,
  });
} catch (err) {
  console.error(`[opencode-acp] 无法启动 ${OPENCODE_BIN} acp: ${err.message}`);
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(1);
}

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
const { StringDecoder } = require('node:string_decoder');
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

// OpenCode stdout -> Cindy stdout (ACP JSON-RPC)
agent.stdout.pipe(process.stdout);
agent.stdout.on('end', () => {
  stdoutEnded = true;
  maybeExit();
});

// 日志写 stderr（Cindy 会截断并写入插件日志）
agent.stderr.on('data', (chunk) => {
  process.stderr.write(chunk);
});

agent.on('error', (err) => {
  console.error(`[opencode-acp] ${OPENCODE_BIN} acp 错误: ${err.message}`);
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(1);
});

agent.on('exit', (code) => {
  // 等 stdout 刷空后再退出，避免丢掉最后一条响应
  if (stdoutEnded) {
    processExited = true;
    if (tempDir) {
      try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
    }
    process.exit(code ?? 1);
  } else {
    processExited = true;
    // stdout 尚未 end，等它 end 后由 maybeExit 处理
  }
});

// 入口退出即 Agent 退出；外部 Agent 退出时入口也要退出
process.on('SIGTERM', () => {
  try { agent.kill('SIGTERM'); } catch {}
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(1);
});
process.on('SIGINT', () => {
  try { agent.kill('SIGINT'); } catch {}
  if (tempDir) {
    try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {}
  }
  process.exit(1);
});
