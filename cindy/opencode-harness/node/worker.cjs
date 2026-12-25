const { spawn } = require('node:child_process');
const readline = require('node:readline');
const path = require('node:path');
const fs = require('node:fs');
const https = require('node:https');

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

// Every provider the user configured in OpenCode is available (opencode free
// daily, the OpenCode Go subscription family, openrouter, lmstudio, unsloth,
// omniroute...). Optionally narrow it with
// OPENCODE_HARNESS_PROVIDERS="opencode,opencode-go".
//
// OpenCode Go is one provider (`opencode-go`) sold under three billing plans:
// Go, Go Plus and Go Teams. A plan changes only the monthly allowance the
// server grants per model (`go.monthly_usage` in the catalog); the model ids
// a task runs with stay `opencode-go/<model>` under every plan, and upgrading
// a plan never adds or removes models. The separate `opencode-go-plus` /
// `opencode-go-teams` provider spellings are still accepted, in case an
// OpenCode version exposes the plans as distinct providers.
const GO_PLANS = ['go', 'go-plus', 'go-teams'];

function isGoFamilyProvider(provider) {
  return (
    provider === 'opencode-go' ||
    provider === 'opencode-go-plus' ||
    provider === 'opencode-go-teams'
  );
}
function providerOf(modelId) {
  const i = modelId.indexOf('/');
  return i === -1 ? 'other' : modelId.slice(0, i);
}

// Default: only the OpenCode-branded providers are shown (opencode, opencode-go,
// opencode-go-plus, opencode-go-teams, opencode-zen, ...). Every other
// configured provider is hidden until enabled:
//   OPENCODE_HARNESS_PROVIDERS="lmstudio,openrouter"   show these
//   OPENCODE_HARNESS_PROVIDERS="all"                    show everything
// Go / Go Plus / Go Teams share the single CLI provider `opencode-go` (same
// endpoint and catalog; the plan only changes the server-side quota), so the
// Plus/Teams ids are recognized here for parity - the picker aliases for
// them are published by main.js and mapped back in node/opencode-acp.js.
function providerFilter() {
  const raw = (process.env.OPENCODE_HARNESS_PROVIDERS || '').trim();
  if (raw === 'all') return { all: true };
  const names = raw
    ? raw.split(',').map((x) => x.trim()).filter(Boolean)
    : ['opencode', 'opencode-go', 'opencode-go-plus', 'opencode-go-teams'];
  return { all: false, names };
}

function isAllowedModel(modelId) {
  const filter = providerFilter();
  if (filter.all) return true;
  const provider = providerOf(modelId);
  return filter.names.some(
    (n) =>
      provider === n ||
      provider.startsWith(n + '-') ||
      // Any Go-family spelling in the filter (`opencode-go`, `opencode-go-plus`
      // or `opencode-go-teams`) selects the whole family: they are one provider
      // under three billing plans, not three different model sets.
      (isGoFamilyProvider(n) && isGoFamilyProvider(provider))
  );
}


function parseModels(stdout) {
  return String(stdout || '')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0)
    .filter(isAllowedModel);
}

const SUPPORTED_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);

// Which Go billing plans include this model, in canonical order. The public
// Go catalog carries `go.monthly_usage` per model (allowance $ for each of
// `go`, `go-plus`, `go-teams`); tolerate `plans`/`plan` spellings too.
function goPlansOf(item) {
  if (!item || typeof item !== 'object') return undefined;
  const usage = item.go && typeof item.go === 'object' ? item.go.monthly_usage : null;
  if (usage && typeof usage === 'object') {
    const plans = GO_PLANS.filter((p) => typeof usage[p] === 'number' && Number.isFinite(usage[p]));
    if (plans.length) return plans;
  }
  if (Array.isArray(item.plans)) {
    const plans = GO_PLANS.filter((p) => item.plans.includes(p));
    if (plans.length) return plans;
  }
  if (typeof item.plan === 'string' && GO_PLANS.includes(item.plan)) return [item.plan];
  return undefined;
}

function parseApiModelDetails(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout || ''));
  } catch {
    return null;
  }
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed && parsed.data) ? parsed.data : null;
  if (!list) return null;
  const details = [];
  const seen = new Set();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const providerId = typeof item.providerID === 'string' ? item.providerID : '';
    const modelId = typeof item.modelID === 'string' ? item.modelID : typeof item.id === 'string' ? item.id : '';
    if (!providerId || !modelId) continue;
    const id = `${providerId}/${modelId}`;
    if (seen.has(id) || !isAllowedModel(id)) continue;
    if (item.enabled === false) continue;
    if (typeof item.status === 'string' && /^(deprecated|disabled|retired)$/i.test(item.status)) continue;
    seen.add(id);
    // The live catalog lists the exact reasoning levels each model supports
    // as `variants`. Normalize to Cindy's effort ids ("none" means no effort).
    const variants = Array.isArray(item.variants) ? item.variants : null;
    const efforts = variants
      ? [...new Set(variants
          .map((v) => (v && typeof v === 'object' ? v.id : v))
          .filter((effort) => typeof effort === 'string' && SUPPORTED_EFFORTS.has(effort)))]
      : undefined;
    const plans = goPlansOf(item);
    details.push({
      id,
      name: typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id,
      provider: providerId,
      status: typeof item.status === 'string' ? item.status : undefined,
      ...(efforts !== undefined ? { efforts } : {}),
      ...(plans ? { plans } : {}),
    });
  }
  return details;
}

// The local `/api/model` catalog does not say which Go plans include a model,
// so annotate Go-family models from the public Go catalog (the same endpoint
// the console pricing pages use). This only adds plan labels; the model list
// itself stays exactly what the local OpenCode server enables, so models the
// workspace plan/policy disables are never offered. Best-effort: any failure
// leaves models unannotated instead of failing the probe.
const GO_CATALOG_URL = 'https://opencode.ai/inference/go/openai/v1/models';
const GO_CATALOG_TTL_MS = 10 * 60 * 1000;
let goCatalogCache = null; // { at: number, plansByModelId: Map<string, string[]> }

function fetchGoCatalogPlans() {
  if (goCatalogCache && Date.now() - goCatalogCache.at < GO_CATALOG_TTL_MS) {
    return Promise.resolve(goCatalogCache.plansByModelId);
  }
  return new Promise((resolve) => {
    const done = (map) => {
      if (map) goCatalogCache = { at: Date.now(), plansByModelId: map };
      resolve(map || new Map());
    };
    let req;
    try {
      req = https.get(
        GO_CATALOG_URL,
        { headers: { Accept: 'application/json' }, timeout: 8000 },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            done(null);
            return;
          }
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            body += chunk;
            if (body.length > 2_000_000) req.destroy();
          });
          res.on('end', () => {
            try {
              const parsed = JSON.parse(body);
              const list = Array.isArray(parsed)
                ? parsed
                : Array.isArray(parsed && parsed.data)
                  ? parsed.data
                  : [];
              const map = new Map();
              for (const item of list) {
                if (!item || typeof item.id !== 'string') continue;
                const plans = goPlansOf(item);
                if (plans) map.set(item.id, plans);
              }
              done(map.size ? map : null);
            } catch {
              done(null);
            }
          });
        }
      );
    } catch {
      done(null);
      return;
    }
    req.on('timeout', () => req.destroy());
    req.on('error', () => done(null));
  });
}

async function annotateGoPlans(modelDetails) {
  if (!Array.isArray(modelDetails) || !modelDetails.length) return modelDetails;
  const needs = modelDetails.some((m) => isGoFamilyProvider(m.provider) && !m.plans);
  if (!needs) return modelDetails;
  const plansByModelId = await fetchGoCatalogPlans();
  if (!plansByModelId.size) return modelDetails;
  for (const m of modelDetails) {
    if (!isGoFamilyProvider(m.provider) || m.plans) continue;
    const bare = m.id.slice(m.id.indexOf('/') + 1);
    const plans = plansByModelId.get(bare);
    if (plans) m.plans = plans;
  }
  return modelDetails;
}

async function probeStatus(opts = {}) {
  let installed = false;
  let version = null;
  let reason = 'not-installed';
  let message = 'OpenCode CLI 未安裝。請先運行：npm install -g @opencode/cli';
  let models;
  let modelDetails;
  let modelsError = null;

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
    // Prefer OpenCode's own model catalog API: it carries the same display
    // names the OpenCode app shows, plus enabled/status flags.
    try {
      const api = await runCommand('opencode', ['api', 'GET', '/api/model'], 60000);
      if (api.code === 0) {
        const details = parseApiModelDetails(api.stdout);
        if (details && details.length > 0) {
          modelDetails = details;
          models = details.map((m) => m.id);
        }
      }
    } catch {
      // older OpenCode CLI or unavailable server: fall back to `opencode models`
    }

    if (!models) {
      try {
        const m = await runCommand('opencode', ['models'], 60000);
        if (m.code === 0) {
          models = parseModels(m.stdout);
          modelDetails = models.map((id) => ({ id, name: id, provider: providerOf(id) }));
        } else {
          modelsError = m.stderr || `opencode models exited with code ${m.code}`;
        }
      } catch (err) {
        modelsError = err.message || String(err);
      }
    }
  }

  if (installed && modelDetails) {
    try {
      await annotateGoPlans(modelDetails);
    } catch {
      // Plan labels are decoration; never fail the probe over them.
    }
  }

  return {
    installed,
    version,
    reason,
    message,
    modelCount: Array.isArray(models) ? models.length : 0,
    ...(opts.includeModels ? { models, modelDetails, modelsError } : {}),
  };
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
      const status = await probeStatus();
      reply({
        jsonrpc: '2.0', id,
        result: {
          installed: status.installed,
          version: status.version,
          reason: status.reason,
          message: status.message,
          modelCount: status.modelCount,
        },
      });
      return;
    }

    if (method === 'opencode/models') {
      let models = [];
      let error = null;

      try {
        const m = await runCommand('opencode', ['models'], 60000);
        if (m.code === 0) {
          models = parseModels(m.stdout);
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

    if (method === 'opencode/harness-status') {
      // One worker call for the resident shell: availability + current model
      // list. `models` is only present when `opencode models` actually
      // succeeded, so transient failures never wipe Cindy's picker.
      const status = await probeStatus({ includeModels: true });
      reply({
        jsonrpc: '2.0', id,
        result: {
          installed: status.installed,
          version: status.version,
          reason: status.reason,
          message: status.message,
          modelCount: status.modelCount,
          models: status.models,
          modelDetails: status.modelDetails,
          modelsError: status.modelsError,
          filtered: !providerFilter().all,
        },
      });
      return;
    }

    if (method === 'opencode/tiers') {
      // 動態返回各分級的模型列表（每次重新從 opencode 獲取最新模型）
      try {
        const m = await runCommand('opencode', ['models'], 60000);
        if (m.code !== 0) {
          throw new Error(m.stderr || `opencode models exited with code ${m.code}`);
        }
        const allLines = parseModels(m.stdout);
        const tiers = {};
        for (const modelId of allLines) {
          const provider = providerOf(modelId);
          (tiers[provider] ||= []).push(modelId);
        }
        reply({ jsonrpc: '2.0', id, result: { tiers, filtered: !providerFilter().all } });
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
