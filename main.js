// OpenCode Harness plugin — main.js (browser sandbox)
//
// 处理插件工具调用（opencode_check / opencode_list_models），并在启动时
// 检测 OpenCode CLI 可用性，通过 PUT /harnesses 向 Cindy 发布执行引擎状态。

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
  let message = 'OpenCode CLI 未安装。请先运行：npm install -g @opencode/cli';
  let version = null;
  let modelCount = 0;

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

  const payload = {
    harnesses: [
      {
        id: 'opencode',
        available,
        reason,
        message,
        version,
        models: [], // 模型列表由 OpenCode ACP 引擎在任务运行时自行上报；此处保持为空即可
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
      // 旧版 Cindy 不支持此端点（404），按「不支持」处理，不阻塞
      console.warn('[opencode-harness] PUT /harnesses returned', res.status);
    }
  } catch (err) {
    // 端点不可用时静默忽略，插件仍可按需启动
    console.warn('[opencode-harness] PUT /harnesses failed:', err.message);
  }
}

// 插件首次加载时检测并发布引擎状态
publishHarnessStatus().catch(() => {});

// 处理来自 Cindy 的工具调用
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

    // 未声明的工具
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
