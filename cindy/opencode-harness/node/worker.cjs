const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

// Windows 上 opencode 是 POSIX shell 脚本，Node.spawn 需要 .cmd 批处理或 .exe。
// 候选按优先级排序：先用 PATH 里的，再用用户 npm 全局目录，最後退回到裸命令名。
const OPENCODE_CANDIDATES = [
  'opencode.cmd',
  'opencode',
  path.join(process.env.APPDATA || '', 'npm', 'opencode.cmd'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'npm', 'opencode.cmd'),
];

// 帶路徑的文件需實際存在；裸命令名需在 PATH 中查找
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
  // 都找不到就返回第一個，由 spawn 失敗後報錯或回退
  return OPENCODE_CANDIDATES[0];
}

const useShell = process.platform === 'win32';

function runCommand(cmd, args, timeoutMs = 30000, candidateIdx = 0) {
  return new Promise((resolve, reject) => {
    const binary = candidateIdx < OPENCODE_CANDIDATES.length
      ? OPENCODE_CANDIDATES[candidateIdx]
      : cmd;
    let stdout = '';
    let stderr = '';
    let child;
    try {
      child = spawn(binary, args, {
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: useShell,
      });
    } catch (err) {
      // 嘗試下一個候選
      if (candidateIdx + 1 < OPENCODE_CANDIDATES.length) {
        resolve(runCommand(cmd, args, timeoutMs, candidateIdx + 1));
        return;
      }
      reject(err);
      return;
    }
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGTERM'); } catch {}
      reject(new Error(`command timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', (err) => {
      clearTimeout(timer);
      if (err.code === 'ENOENT' && candidateIdx + 1 < OPENCODE_CANDIDATES.length) {
        resolve(runCommand(cmd, args, timeoutMs, candidateIdx + 1));
        return;
      }
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) return;
      resolve({ code, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

// 只保留 OpenCode 官方供應商的模型，排除第三方（openrouter/*, unsloth/* 等）
function isOpenCodeModel(modelId) {
  return (
    modelId.startsWith('opencode/') ||
    modelId.startsWith('opencode-go/') ||
    modelId.startsWith('omniroute/')
  );
}

// 動態分級：根據模型前綴分類，不硬編碼具體模型名單
function tierOfModel(modelId) {
  if (modelId.startsWith('opencode-go/')) {
    return 'opencode_go'; // 付費 OpenCode Go 模型
  }
  if (modelId.startsWith('omniroute/')) {
    return 'omniroute'; // OpenCode 自動路由
  }
  if (modelId.startsWith('opencode/')) {
    return 'opencode'; // OpenCode 免費每日模型
  }
  return 'unknown';
}

readline.createInterface({ input: process.stdin }).on('line', async function (line) {
  let request;
  try {
    request = JSON.parse(line);
  } catch {
    reply({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }

  const { method, params, id } = request;

  try {
    if (method === 'echo') {
      reply({ jsonrpc: '2.0', id, result: { text: String(params?.text || '') } });
      return;
    }

    if (method === 'opencode/check') {
      let installed = false;
      let version = null;
      let reason = 'not-installed';
      let message = 'OpenCode CLI 未安裝。請先運行：npm install -g @opencode/cli';
      let modelCount = 0;

      try {
        const v = await runCommand('opencode', ['--version'], 15000);
        if (v.code === 0) {
          installed = true;
          version = v.stdout.replace(/^opencode\s*/i, '').trim() || 'unknown';
          reason = null;
          message = null;
        } else {
          reason = 'not-installed';
          message = 'OpenCode CLI 未找到或不可運行。';
        }
      } catch (err) {
        reason = 'error';
        message = err.message || String(err);
      }

      if (installed) {
        try {
          const m = await runCommand('opencode', ['models'], 60000);
          if (m.code === 0 && m.stdout) {
            const allLines = m.stdout.split('\n').map((l) => l.trim()).filter((l) => l.length > 0);
            // 只計算 OpenCode 官方供應商的模型
            const ocModels = allLines.filter(isOpenCodeModel);
            modelCount = ocModels.length;
          }
        } catch {
          // 模型列表獲取失敗不影響可用性判斷
        }
      }

      reply({
        jsonrpc: '2.0', id,
        result: { installed, version, reason, message, modelCount },
      });
      return;
    }

    if (method === 'opencode/models') {
      let models = [];
      let error = null;

      try {
        const m = await runCommand('opencode', ['models'], 60000);
        if (m.code === 0 && m.stdout) {
          const allLines = m.stdout.split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0);
          // 僅返回 OpenCode 官方供應商的模型，排除 openrouter/*, unsloth/* 等第三方
          models = allLines.filter(isOpenCodeModel);
        } else {
          error = m.stderr || `opencode models exited with code ${m.code}`;
        }
      } catch (err) {
        error = err.message || String(err);
      }

      reply({
        jsonrpc: '2.0', id,
        ...(error ? { error: { code: -32603, message: error } } : { result: { models } }),
      });
      return;
    }

    if (method === 'opencode/tiers') {
      // 動態返回各分級的模型列表（每次重新從 opencode 獲取最新模型）
      try {
        const m = await runCommand('opencode', ['models'], 60000);
        const tiers = { opencode: [], opencode_go: [], omniroute: [] };
        if (m.code === 0 && m.stdout) {
          const allLines = m.stdout.split('\n')
            .map((l) => l.trim())
            .filter((l) => l.length > 0)
            .filter(isOpenCodeModel);
          for (const modelId of allLines) {
            const t = tierOfModel(modelId);
            if (tiers[t]) {
              tiers[t].push(modelId);
            }
          }
        }
        reply({ jsonrpc: '2.0', id, result: { tiers } });
      } catch (err) {
        reply({
          jsonrpc: '2.0', id,
          error: { code: -32603, message: err.message || String(err) },
        });
      }
      return;
    }

    reply({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
  } catch (err) {
    reply({
      jsonrpc: '2.0', id,
      error: { code: -32603, message: err.message || String(err) },
    });
  }
});
