// OpenCode Harness plugin — main.js (browser sandbox)
//
// Handles plugin tool calls (opencode_check / opencode_list_models), and keeps
// Cindy's view of the OpenCode engine in sync with the local OpenCode CLI:
//   - publishes availability + the current OpenCode-native model list via
//     PUT /harnesses on startup;
//   - refreshes immediately when Cindy asks (harnesses-refresh-requested while
//     the user opens the model picker);
//   - refreshes periodically in the background so models removed from OpenCode
//     do not stay selectable in Cindy.
// Only OpenCode native providers are exposed (opencode/* free daily,
// opencode-go/* paid, plus its Go Plus / Go Teams plan aliases - see
// GO_PLAN_ALIASES below). The model list always comes from `opencode models`.

async function askWorker(method, params = {}) {
  const response = await cindy.node.request({
    method,
    callId: null,
    params,
    timeoutMs: 60000,
  });
  return response;
}

const HARNESS_ID = 'opencode';
const REFRESH_INTERVAL_MS = 60 * 1000;
const MAX_MODELS = 200;

function providerOf(modelId) {
  const i = modelId.indexOf('/');
  return i === -1 ? 'other' : modelId.slice(0, i);
}

const PROVIDER_LABELS = {
  opencode: 'OpenCode API Free',
  'opencode-go': 'OpenCode API Go',
  'opencode-go-plus': 'OpenCode API Go Plus',
  'opencode-go-teams': 'OpenCode API Go Teams',
  lmstudio: 'LM Studio local model',
  openrouter: 'OpenRouter model',
  unsloth: 'Unsloth local model',
  omniroute: 'OmniRoute model',
};

const PROVIDER_GROUPS = {
  opencode: 'OpenCode Free',
  'opencode-go': 'OpenCode Go',
  'opencode-go-plus': 'OpenCode Go Plus',
  'opencode-go-teams': 'OpenCode Go Teams',
};

// Go, Go Plus and Go Teams are subscription plans over the single OpenCode
// CLI provider `opencode-go`: same endpoint (inference/go/openai/v1, zen/go
// alias), same model catalog and the same account credential - only the
// server-side quota differs. The picker therefore also publishes each
// `opencode-go/*` model under the Plus and Teams provider ids, and the ACP
// entry (node/opencode-acp.js) maps those ids back to `opencode-go/*`
// before forwarding to `opencode acp`, which knows only the base provider.
const GO_PLAN_ALIASES = [
  { provider: 'opencode-go-plus', group: 'OpenCode Go Plus', plan: 'go-plus' },
  { provider: 'opencode-go-teams', group: 'OpenCode Go Teams', plan: 'go-teams' },
];

function providerLabel(provider) {
  return PROVIDER_LABELS[provider] || `${provider} model`;
}

const EFFORT_ORDER = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

function fallbackModelEfforts(modelId) {
  // Only used when the API catalog does not expose variants (older CLI).
  if (/^opencode-go(?:-(?:plus|teams))?\//.test(modelId)) return ['low', 'high', 'max'];
  if (modelId.startsWith('opencode/') && modelId.includes('-free')) return ['low', 'high', 'max'];
  return [];
}

function normalizeEfforts(raw, modelId) {
  if (!Array.isArray(raw)) return fallbackModelEfforts(modelId);
  const wanted = new Set(raw);
  return EFFORT_ORDER.filter((effort) => wanted.has(effort));
}

function buildModelEntries(modelList) {
  const seen = new Set();
  const models = [];
  for (const raw of Array.isArray(modelList) ? modelList : []) {
    const isObject = raw && typeof raw === 'object';
    const id = String(isObject ? raw.id || '' : raw || '').trim();
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    const provider = providerOf(id);
    const suffix = providerOf(id) === 'other' ? '' : id.slice(provider.length);
    const displayName = String(isObject && raw.name ? raw.name : id).trim() || id;
    const efforts = normalizeEfforts(isObject ? raw.efforts : undefined, id);
    const pushEntry = (entryId, entryProvider, entryGroup) => {
      models.push({
        id: entryId,
        name: displayName.slice(0, 200),
        description: providerLabel(entryProvider).slice(0, 200),
        group: entryGroup.slice(0, 200),
        efforts,
      });
    };
    pushEntry(id, provider, PROVIDER_GROUPS[provider] || provider);
    if (provider === 'opencode-go') {
      // Publish the same model under the Go Plus / Go Teams plan ids too
      // (see GO_PLAN_ALIASES); the ACP entry maps them back to opencode-go.
      // When the worker annotated plan metadata (`plans` from the Go
      // catalog), only publish the alias for plans that include the model.
      const plans = isObject && Array.isArray(raw.plans) ? raw.plans : null;
      for (const alias of GO_PLAN_ALIASES) {
        if (models.length >= MAX_MODELS) break;
        if (plans && !plans.includes(alias.plan)) continue;
        pushEntry(`${alias.provider}${suffix}`, alias.provider, alias.group);
      }
    }
    if (models.length >= MAX_MODELS) break;
  }
  return models;
}

async function fetchHarnessStatus() {
  const statusResp = await askWorker('opencode/harness-status');
  if (!statusResp || !statusResp.ok || !statusResp.result) {
    throw new Error((statusResp && statusResp.message) || 'Worker did not return OpenCode status');
  }
  return statusResp.result;
}

let publishInFlight = null;
let publishQueued = false;
let lastPublishedBody = null;
let lastGoodModels = null;

async function buildPayload() {
  let status;
  try {
    status = await fetchHarnessStatus();
  } catch (err) {
    return {
      harnesses: [
        {
          id: HARNESS_ID,
          available: false,
          reason: 'error',
          message: String((err && err.message) || err).slice(0, 200),
        },
      ],
    };
  }

  if (!status.installed) {
    const unavailable = {
      id: HARNESS_ID,
      available: false,
      reason: status.reason || 'not-installed',
      message: status.message || 'OpenCode CLI not installed. Please run: npm install -g @opencode/cli',
    };
    return { harnesses: [unavailable] };
  }

  const entry = {
    id: HARNESS_ID,
    available: true,
  };
  // Cindy's /harnesses parser rejects null for optional fields: omit them.
  if (typeof status.version === 'string' && status.version) entry.version = status.version;

  if (Array.isArray(status.models)) {
    // A successful OpenCode catalog call is authoritative: removed models
    // disappear here, and the whole list replaces Cindy's previous list.
    lastGoodModels = buildModelEntries(
      Array.isArray(status.modelDetails) && status.modelDetails.length
        ? status.modelDetails
        : status.models
    );
    entry.models = lastGoodModels;
  } else if (lastGoodModels) {
    // Transient CLI failure: keep the last known list instead of clearing it.
    entry.models = lastGoodModels;
  }

  return { harnesses: [entry] };
}

async function doPublish() {
  const payload = await buildPayload();
  const body = JSON.stringify(payload);
  if (body === lastPublishedBody) return;
  try {
    const res = await fetch('/harnesses', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body,
    });
    if (!res.ok) {
      // Old Cindy does not support this endpoint (404), treat as unsupported.
      console.warn('[opencode-harness] PUT /harnesses returned', res.status);
      return;
    }
    lastPublishedBody = body;
  } catch (err) {
    // Silently ignore when endpoint unavailable, plugin can still start on demand.
    console.warn('[opencode-harness] PUT /harnesses failed:', err.message);
  }
}

function publishHarnessStatus() {
  if (publishInFlight) {
    publishQueued = true;
    return publishInFlight;
  }
  publishInFlight = doPublish().finally(() => {
    publishInFlight = null;
    if (publishQueued) {
      publishQueued = false;
      publishHarnessStatus().catch(() => {});
    }
  });
  return publishInFlight;
}

// Publish once on load and keep polling while the plugin is resident.
publishHarnessStatus().catch(() => {});
setInterval(() => {
  publishHarnessStatus().catch(() => {});
}, REFRESH_INTERVAL_MS);

// Handle tool calls and host refresh requests from Cindy
cindy.onHostMessage(async function (msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'harnesses-refresh-requested') {
    publishHarnessStatus().catch(() => {});
    return;
  }

  if (msg.type !== 'tool-call') return;

  const tool = msg.tool;
  const callId = msg.callId;
  const args = msg.args || {};

  try {
    if (tool === 'opencode_check') {
      const response = await askWorker('opencode/check');
      if (!response.ok) {
        await cindy.send({
          type: 'tool-result', callId, ok: false,
          errorCode: 'WORKER_ERROR', message: response.message,
        });
        return;
      }
      await cindy.send({
        type: 'tool-result', callId, ok: true,
        result: response.result,
      });
      return;
    }

    if (tool === 'opencode_list_models') {
      const response = await askWorker('opencode/models');
      if (!response.ok) {
        await cindy.send({
          type: 'tool-result', callId, ok: false,
          errorCode: 'WORKER_ERROR', message: response.message,
        });
        return;
      }
      await cindy.send({
        type: 'tool-result', callId, ok: true,
        result: response.result,
      });
      return;
    }

    // Undeclared tool
    await cindy.send({
      type: 'tool-result', callId, ok: false,
      errorCode: 'UNKNOWN_TOOL', message: `未知工具: ${tool}`,
    });
  } catch (err) {
    await cindy.send({
      type: 'tool-result', callId, ok: false,
      errorCode: 'EXCEPTION', message: err.message || String(err),
    });
  }
});
