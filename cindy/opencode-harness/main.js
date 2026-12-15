// OpenCode Harness plugin — main.js (browser sandbox)
//
// Handles plugin tool calls (opencode_check / opencode_list_models), and on
// startup detects OpenCode CLI availability and publishes the execution engine
// status to Cindy via PUT /harnesses. Only OpenCode native providers are
// exposed (opencode/* free daily, opencode-go/* paid).

async function askWorker(method, params = {}) {
  const response = await cindy.node.request({
    method,
    callId: null,
    params,
    timeoutMs: 30000,
  });
  return response;
}

async function publishHarnessStatus() {
  let available = false;
  let reason = 'not-installed';
  let message = 'OpenCode CLI not installed. Please run: npm install -g @opencode/cli';
  let version = null;
  let modelCount = 0;
  let tiers = { opencode: [], opencode_go: [] };

  try {
    const check = await askWorker('opencode/check');
    if (check.ok && check.result && check.result.installed) {
      available = true;
      version = check.result.version;
      modelCount = check.result.modelCount || 0;
      reason = null;
      message = null;
    } else {
      reason = check.result?.reason || 'not-installed';
      message = check.result?.message || message;
    }
  } catch (err) {
    reason = 'error';
    message = err.message || String(err);
  }

  // Fetch dynamic tiered model list (only OpenCode native providers)
  if (available) {
    try {
      const tiersResp = await askWorker('opencode/tiers');
      if (tiersResp.ok && tiersResp.result && tiersResp.result.tiers) {
        tiers = tiersResp.result.tiers;
      }
    } catch {
      //  tiers 獲取失敗不影響狀態發布
    }
  }

  // 扁平化所有模型供 Cindy 模型選擇器使用
  const allModels = [
    ...tiers.opencode,
    ...tiers.opencode_go,
  ];

  const payload = {
    harnesses: [
      {
        id: 'opencode',
        available,
        reason,
        message,
        version,
        models: allModels.map((m) => ({
          id: m,
          name: m,
          description: tierLabel(m),
          group: tierOf(m),
          efforts: tierEfforts(m),
        })),
      },
    ],
  };

  try {
    const res = await fetch('/harnesses', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      // Old Cindy does not support this endpoint (404), treat as unsupported, do not block
      console.warn('[opencode-harness] PUT /harnesses returned', res.status);
    }
  } catch (err) {
    // Silently ignore when endpoint unavailable, plugin can still start on demand
    console.warn('[opencode-harness] PUT /harnesses failed:', err.message);
  }
}

function tierOf(modelId) {
  if (modelId.startsWith('opencode-go/')) return 'opencode_go';
  if (modelId.startsWith('opencode/')) return 'opencode';
  return 'unknown';
}

function tierLabel(modelId) {
  const t = tierOf(modelId);
  const labels = {
    opencode: 'OpenCode free daily model',
    opencode_go: 'OpenCode Go paid model',
    unknown: 'unknown',
  };
  return labels[t] || labels.unknown;
}

function tierEfforts(modelId) {
  // Only paid models and some free models support thinking depth, return common tiers here
  if (modelId.startsWith('opencode-go/')) {
    return ['minimal', 'low', 'medium', 'high'];
  }
  if (modelId.startsWith('opencode/') && modelId.includes('-free')) {
    return ['low', 'medium'];
  }
  return [];
}

// Detect and publish engine status on plugin first load
publishHarnessStatus().catch(() => {});

// Handle tool calls from Cindy
cindy.onHostMessage(async function (msg) {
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
