// Locate and start the OpenCode CLI, shared by worker.cjs and opencode-acp.js.
//
// The result is always an absolute path: cmd.exe would otherwise look into the
// current folder before PATH, and an `opencode.cmd` lying in a project would run
// instead of the real CLI.
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const WINDOWS = process.platform === 'win32';

function isFile(file) {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

function findOpenCode(env = process.env) {
  const dirs = String(env.PATH || env.Path || '')
    .split(path.delimiter)
    .map((dir) => dir.replace(/^"|"$/g, ''))
    .filter((dir) => path.isAbsolute(dir));
  if (WINDOWS) {
    // A program started from the Start menu can miss npm's folder in PATH.
    if (env.APPDATA) dirs.push(path.join(env.APPDATA, 'npm'));
    if (env.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, 'Programs', 'npm'));
  }
  // The npm shim opencode.cmd only starts one of these; going there directly
  // needs no cmd.exe, so stopping the process stops OpenCode itself.
  const names = WINDOWS
    ? ['opencode.exe', path.join('node_modules', '@opencode', 'cli', 'bin', 'opencode.exe'), 'opencode.cmd']
    : ['opencode'];
  for (const dir of dirs) {
    for (const name of names) {
      const file = path.join(dir, name);
      if (isFile(file)) return file;
    }
  }
  return null;
}

// `args` must be fixed words from this plugin: a .cmd file needs cmd.exe.
function startOpenCode(bin, args, options = {}) {
  const base = { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...options };
  if (WINDOWS && /\.(cmd|bat)$/i.test(bin)) {
    // /s /c strips the outer quote pair, leaving a correctly quoted command
    // even when bin contains spaces (the sandbox test uses "open code").
    const command = `"${bin}"${args.length ? ' ' + args.join(' ') : ''}`;
    return spawn(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${command}"`], {
      ...base,
      shell: false,
      windowsVerbatimArguments: true,
    });
  }
  return spawn(bin, args, { ...base, shell: false });
}

function stopOpenCode(child) {
  if (WINDOWS && child.pid) {
    // Behind a .cmd file the CLI is a grandchild; kill() would leave it running.
    spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    return;
  }
  child.kill('SIGTERM');
}

module.exports = { findOpenCode, startOpenCode, stopOpenCode };
