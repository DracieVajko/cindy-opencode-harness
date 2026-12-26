#!/usr/bin/env python3
"""
Cindy <-> OpenCode harness adapter.

Lets Cindy use the OpenCode harness (the `opencode` CLI) the same way it uses
the Pi harness: one-shot print mode, JSONL event mode, and a long-lived RPC
mode over stdio. All model traffic goes through OpenCode, so Cindy can reach
every provider configured in OpenCode: free daily models (`opencode/*`),
subscription models (`opencode-go/*`), local models (`lmstudio/*`, `unsloth/*`)
and any other provider (`openrouter/*`, `omniroute/*`, ...). By default only
the OpenCode-branded providers are listed; set OPENCODE_HARNESS_PROVIDERS to
show others (or "all" for everything).

Works like Pi:

    adapter.py --print "Review this code"                          # like `pi --print`
    adapter.py --model opencode-go/qwen4-max --print "..."         # pick any OpenCode model
    adapter.py --mode json "..." > events.jsonl                    # like `pi --mode json`
    adapter.py --mode rpc                                          # like `pi --mode rpc`
    adapter.py --list-models                                       # like `pi --list-models`

Config: <workdir>/.opencode-cindy/config.json, or --config-dir, or the
bundled config.json next to this file.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys

ADAPTER_DIR = os.path.dirname(os.path.abspath(__file__))
ADAPTER_VERSION = "1.0.0"

# Windows looks into the current folder before PATH unless this is set, so an
# opencode.cmd lying in a project would run instead of the real CLI.
os.environ.setdefault("NoDefaultCurrentDirectoryInExePath", "1")


def find_opencode():
    found = os.environ.get("OPENCODE_BIN") or shutil.which("opencode") or "opencode"
    if found.lower().endswith((".cmd", ".bat")):
        # cmd.exe would interpret &, | and % inside a prompt. The npm shim only
        # starts this program, so start it directly.
        exe = os.path.join(os.path.dirname(found), "node_modules", "@opencode", "cli", "bin", "opencode.exe")
        if os.path.isfile(exe):
            return exe
    return found


OPENCODE_BIN = find_opencode()
_CMD_SPECIAL = re.compile(r'["%&|<>^!\r\n]')

DEFAULT_MODEL = "opencode/nemotron-3.5-lightning-free"

DEFAULT_CONFIG = {
    "defaultModel": DEFAULT_MODEL,
    "defaultTier": "opencode",
    "aliases": {
        "fd": DEFAULT_MODEL,
        "free": DEFAULT_MODEL,
        "go": "opencode-go/deepseek-v4.1-flash",
        "opencode-go": "opencode-go/deepseek-v4.1-flash",
    },
}

# Providers are whatever the user configured in OpenCode. Optional narrowing
# via config "providers": [...] or OPENCODE_HARNESS_PROVIDERS="opencode,opencode-go".
def provider_of(model_id):
    return model_id.split("/", 1)[0] if "/" in model_id else "other"


def provider_filter():
    """Default: OpenCode-branded providers only; the rest stay hidden.

    OPENCODE_HARNESS_PROVIDERS="lmstudio,openrouter" shows those,
    OPENCODE_HARNESS_PROVIDERS="all" shows every configured provider.
    """
    raw = os.environ.get("OPENCODE_HARNESS_PROVIDERS", "").strip()
    if raw == "all":
        return {"all": True}
    names = [x.strip() for x in raw.split(",") if x.strip()] or ["opencode"]
    return {"all": False, "names": names}


def is_allowed_model(model_id):
    flt = provider_filter()
    if flt["all"]:
        return True
    provider = provider_of(model_id)
    return any(provider == n or provider.startswith(n + "-") for n in flt["names"])


def tier_of_model(model_id):
    """Group by provider prefix - no hardcoded model lists."""
    return provider_of(model_id)


# ---------------------------------------------------------------------------

def die(code, message):
    sys.stderr.write(message + "\n")
    sys.exit(code)


def load_config(config_dir=None):
    config = json.loads(json.dumps(DEFAULT_CONFIG))  # deep copy
    # Later files win: bundled, project, --config-dir, OPENCODE_CINDY_CONFIG.
    candidates = [
        os.path.join(ADAPTER_DIR, "config.json"),
        os.path.join(os.getcwd(), ".opencode-cindy", "config.json"),
    ]
    if config_dir:
        candidates.append(os.path.join(config_dir, "config.json"))
    env = os.environ.get("OPENCODE_CINDY_CONFIG")
    if env:
        candidates.append(env)
    for path in candidates:
        if path and os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    user = json.load(fh)
            except Exception as exc:  # config is optional
                sys.stderr.write(f"warning: could not load config {path}: {exc}\n")
                continue
            if "aliases" in user:
                config["aliases"].update(user["aliases"])
            if "defaultModel" in user:
                config["defaultModel"] = user["defaultModel"]
            if "defaultTier" in user:
                config["defaultTier"] = user["defaultTier"]
    return config


# ---------------------------------------------------------------------------
# OpenCode catalog — fetched live from `opencode models`, filtered to
# OpenCode native providers only (no third-party openrouter/unsloth/etc.)
# ---------------------------------------------------------------------------

_catalog = None


def catalog_models(force=False):
    """List of OpenCode-native model ids (`opencode models`, filtered)."""
    global _catalog
    if _catalog is not None and not force:
        return _catalog
    try:
        proc = subprocess.run(
            [OPENCODE_BIN, "models"],
            capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=120,
        )
    except FileNotFoundError:
        die(1, f"error: OpenCode CLI not found ('{OPENCODE_BIN}' is not on PATH). "
               f"Install it: npm install -g @opencode/cli")
    except subprocess.TimeoutExpired:
        die(1, "error: `opencode models` timed out")
    if proc.returncode != 0:
        die(1, f"error: `opencode models` failed:\n{proc.stderr.strip()}")
    all_models = [line.strip() for line in proc.stdout.splitlines() if line.strip()]
    _catalog = [m for m in all_models if is_allowed_model(m)]
    return _catalog


def tier_of(model_id, config=None):
    """Dynamic tier by prefix — always reflects current OpenCode catalog."""
    return tier_of_model(model_id)


def resolve_model(spec, config, catalog=None):
    """Resolve a user-supplied model spec to a full OpenCode model id."""
    if not spec:
        spec = config["defaultModel"]
    spec = spec.strip()
    aliases = config["aliases"]
    key = spec.lower()
    if key in aliases:
        return aliases[key]
    catalog = catalog if catalog is not None else catalog_models()
    if spec in catalog:
        return spec
    if "/" in spec:
        # Passthrough: looks like provider/model; let OpenCode validate it.
        return spec
    low = spec.lower()
    hits = [m for m in catalog if low in m.lower()]
    if not hits:
        tail = low.split("/")[-1]
        hits = [m for m in catalog if m.lower().startswith(tail)]
    if len(hits) == 1:
        return hits[0]
    if hits:
        die(1, f"error: model '{spec}' matches several OpenCode models: "
               f"{', '.join(hits[:8])}. Use the full id (e.g. opencode-go/qwen4-max).")
    die(1, f"error: unknown OpenCode model '{spec}'. Run `--list-models` to see available models.")


# ---------------------------------------------------------------------------
# Prompt assembly (@file expansion like Pi)
# ---------------------------------------------------------------------------

_FILE_TOKEN = re.compile(r"@(\S+)")


def expand_prompt(prompt):
    def repl(m):
        path = m.group(1)
        try:
            with open(path, "r", encoding="utf-8") as fh:
                body = fh.read()
            return f"\n[contents of {path}]\n{body}\n[end of {path}]\n"
        except (OSError, UnicodeDecodeError, ValueError):
            return m.group(0)  # an e-mail address or a decorator, not a file
    return _FILE_TOKEN.sub(repl, prompt)


def assemble_prompt(args):
    parts = []
    if not sys.stdin.isatty():
        parts.append(sys.stdin.read())
    if args.message:
        # Only what the user typed may name files. Piped text (a diff, a mail) is
        # data: an "@C:/secret.txt" inside it must not be read and sent away.
        parts.append(expand_prompt(" ".join(args.message)))
    return "\n".join(p for p in parts if p)


# ---------------------------------------------------------------------------
# Running OpenCode
# ---------------------------------------------------------------------------

def build_run_cmd(model=None, session=None, continue_=False, fork=False,
                  auto=False, thinking=None, title=None, archived=False):
    cmd = [OPENCODE_BIN, "run", "--format", "json"]
    if thinking and thinking != "off":
        cmd.append("--thinking")
        if model and "#" not in model:
            model = f"{model}#{thinking}"  # OpenCode takes the level as a model variant
    if model:
        cmd += ["--model", model]
    if session:
        cmd += ["--session", session]
    if continue_:
        cmd.append("--continue")
    if fork:
        cmd.append("--fork")
    if auto:
        cmd.append("--auto")
    if title:
        cmd += ["--title", title]
    if archived:
        cmd.append("--archived")
    return cmd


class OpenCodeRun:
    """Run `opencode run`, invoking `on_event(parsed_event)` for each JSONL event."""

    def __init__(self, cmd, model=None, prompt=""):
        self.cmd = cmd
        self.model = model
        self.prompt = prompt
        self.text = []
        self.cost = 0.0
        self.tokens = {"input": 0, "output": 0, "reasoning": 0}
        self.reason = None
        self.session_id = None
        self.error = None
        self.returncode = None

    def run(self, on_event=None):
        # Short prompts travel as a `-- <message>` argument; long prompts go
        # via stdin to avoid OS argument-length limits. So does every prompt when
        # only a .cmd shim is available, because cmd.exe would interpret it.
        cmd = list(self.cmd)
        shim = cmd[0].lower().endswith((".cmd", ".bat"))
        if shim and any(_CMD_SPECIAL.search(arg) for arg in cmd[1:]):
            self.error = {"type": "adapter", "message": "model, session and title may not contain \" % & | < > ^ !"}
            return self
        kwargs = {}
        if shim or len(self.prompt) > 2000:
            kwargs["input"] = self.prompt
        else:
            kwargs["stdin"] = subprocess.DEVNULL
            cmd += ["--", self.prompt]
        try:
            proc = subprocess.run(
                cmd,
                capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=600, **kwargs,
            )
        except FileNotFoundError:
            die(1, f"error: OpenCode CLI not found ('{OPENCODE_BIN}' is not on PATH). "
                   f"Install: npm install -g @opencode/cli")
        except subprocess.TimeoutExpired:
            self.error = {"type": "adapter", "message": "opencode run timed out"}
            return self
        self.returncode = proc.returncode
        for line in (proc.stdout or "").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                sys.stderr.write(f"[opencode] {line}\n")
                continue
            if on_event:
                on_event(event)
            self._apply(event)
        for line in (proc.stderr or "").splitlines():
            if line.strip():
                sys.stderr.write(f"[opencode] {line}\n")
        if self.returncode not in (0, None):
            self.error = self.error or {
                "type": "adapter",
                "message": f"opencode run exited with code {self.returncode}",
            }
        return self

    def _apply(self, event):
        etype = event.get("type")
        part = event.get("part") or {}
        if etype == "error":
            self.error = event.get("error", event)
        elif etype == "text":
            text = part.get("text")
            if text:
                self.text.append(text)
        elif etype == "step_finish":
            self.reason = part.get("reason", self.reason)
            toks = part.get("tokens") or {}
            for k in ("input", "output", "reasoning"):
                if k in toks:
                    self.tokens[k] += int(toks[k] or 0)
            if part.get("cost"):
                self.cost += float(part["cost"])
        elif etype == "message_end":
            msg = part.get("message") or {}
            if isinstance(msg, dict) and msg.get("content"):
                self.text.append(msg["content"])
        elif etype == "step_start":
            self.session_id = part.get("sessionID", self.session_id)


# ---------------------------------------------------------------------------
# Modes
# ---------------------------------------------------------------------------

def run_and_collect(args, config):
    catalog = catalog_models()
    model = resolve_model(args.model, config, catalog)
    prompt = assemble_prompt(args)
    cmd = build_run_cmd(
        model=model, session=args.session, continue_=args.continue_,
        fork=args.fork, auto=args.auto, thinking=args.thinking,
        title=args.title, archived=args.archived,
    )
    return OpenCodeRun(cmd, model, prompt).run(), model


def cmd_print(args, config):
    run, model = run_and_collect(args, config)
    answer = "".join(run.text)
    sys.stdout.write(answer)
    if not answer.endswith("\n"):
        sys.stdout.write("\n")
    if run.error:
        sys.stderr.write(f"error: {json.dumps(run.error, ensure_ascii=False)}\n")
    if args.verbose:
        sys.stderr.write(f"[model={run.model or model} cost={run.cost} "
                         f"tokens={run.tokens} reason={run.reason}]\n")
    sys.exit(0 if run.returncode == 0 else 1)


def cmd_json(args, config):
    run, model = run_and_collect(args, config)
    # Emit a clean, ordered JSONL stream (like `pi --mode json`).
    sys.stdout.write(json.dumps({
        "type": "session_header", "model": run.model or model,
        "sessionID": run.session_id,
    }, ensure_ascii=False) + "\n")
    for text in run.text:
        sys.stdout.write(json.dumps({"type": "text", "text": text},
                                    ensure_ascii=False) + "\n")
    if run.error:
        sys.stdout.write(json.dumps({"type": "error", "error": run.error},
                                    ensure_ascii=False) + "\n")
    sys.stdout.write(json.dumps({"type": "agent_end", "ok": run.returncode == 0,
                                 "cost": run.cost, "tokens": run.tokens,
                                 "reason": run.reason},
                                ensure_ascii=False) + "\n")
    sys.exit(0 if run.returncode == 0 else 1)


# ---------------------------------------------------------------------------
# RPC mode (long-lived, like `pi --mode rpc`)
# ---------------------------------------------------------------------------

def rpc_send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


def rpc_prompt(cmd, config, catalog):
    prompt = cmd.get("prompt", "")
    model = resolve_model(cmd.get("model"), config, catalog)
    run_cmd = build_run_cmd(
        model=model, session=cmd.get("session"), continue_=bool(cmd.get("continue")),
        fork=bool(cmd.get("fork")), auto=bool(cmd.get("auto")),
        thinking=cmd.get("thinking"), title=cmd.get("title"),
    )
    run = OpenCodeRun(run_cmd, model, expand_prompt(prompt)).run()
    rid = cmd.get("id")
    result = {"ok": run.returncode == 0, "model": run.model or model,
              "sessionID": run.session_id, "cost": run.cost,
              "tokens": run.tokens, "reason": run.reason}
    if run.error:
        result["error"] = run.error
    rpc_send({"id": rid, "type": "response", **result})
    for text in run.text:
        rpc_send({"id": rid, "type": "text", "text": text})
    rpc_send({"id": rid, "type": "end", "ok": run.returncode == 0})


def cmd_rpc(args, config):
    catalog = catalog_models()
    rpc_send({"type": "hello", "adapter": "cindy-opencode-adapter",
              "version": ADAPTER_VERSION, "opencode": OPENCODE_BIN})
    while True:
        line = sys.stdin.readline()
        if not line:
            break
        line = line.strip()
        if not line:
            continue
        try:
            cmd = json.loads(line)
        except json.JSONDecodeError as exc:
            rpc_send({"id": None, "type": "error",
                      "error": {"type": "adapter", "message": f"invalid JSON: {exc}"}})
            continue
        if not isinstance(cmd, dict):
            rpc_send({"id": None, "type": "error",
                      "error": {"type": "adapter", "message": "expected a JSON object"}})
            continue
        ctype = cmd.get("type")
        rid = cmd.get("id")
        if ctype == "shutdown":
            rpc_send({"id": rid, "type": "response", "ok": True})
            break
        elif ctype == "version":
            rpc_send({"id": rid, "type": "response", "ok": True,
                      "adapter": ADAPTER_VERSION, "opencode": OPENCODE_BIN})
        elif ctype == "models":
            search = cmd.get("search")
            models = catalog_models()
            if search:
                low = search.lower()
                models = [m for m in models if low in m.lower()]
            rpc_send({"id": rid, "type": "models", "models": models,
                      "default": config["defaultModel"]})
        elif ctype == "tiers":
            # Dynamic tiers — always reflect current OpenCode catalog
            tiers = {}
            for m in catalog:
                tiers.setdefault(tier_of_model(m), []).append(m)
            rpc_send({"id": rid, "type": "tiers", "tiers": tiers})
        elif ctype == "prompt":
            try:
                rpc_prompt(cmd, config, catalog)
            except SystemExit:  # die() has written the reason to stderr
                rpc_send({"id": rid, "type": "error",
                          "error": {"type": "adapter", "message": "the prompt could not be run; see stderr"}})
        else:
            rpc_send({"id": rid, "type": "error",
                      "error": {"type": "adapter", "message": f"unknown command type: {ctype}"}})
    sys.exit(0)


# ---------------------------------------------------------------------------
# Interactive mode (TTY chat when run with no flags)
# ---------------------------------------------------------------------------

def cmd_interactive(config):
    catalog = catalog_models()
    model = config["defaultModel"]
    session = None
    continue_mode = False
    auto_approve = False
    print(f"cindy-opencode-adapter {ADAPTER_VERSION} (OpenCode CLI: {OPENCODE_BIN})")
    print(f"Default model: {model}  ({tier_of_model(model)})")
    print("OpenCode-branded providers are listed by default; others are hidden.")
    print("Set OPENCODE_HARNESS_PROVIDERS=\"lmstudio,openrouter\" (or \"all\") to show more.\n")
    print("Type a prompt and press Enter. Commands:")
    print("  /model <id>    - switch model (aliases: fd=free daily, go=OpenCode Go)")
    print("  /list [search] - list OpenCode models")
    print("  /tiers         - list dynamic tier groups")
    print("  /session <id>  - pin an OpenCode session id (empty = fresh session)")
    print("  /continue      - continue the last OpenCode session this turn")
    print("  /auto          - toggle auto-approve of OpenCode permissions")
    print("  /quit          - exit. Ctrl-D also exits.\n")
    while True:
        try:
            prompt = input("opencode-cindy> ")
        except EOFError:
            print()
            break
        if not prompt.strip():
            continue
        if prompt.startswith("/"):
            parts = prompt.split()
            c = parts[0].lower()
            if c in ("/quit", "/exit", "/q"):
                break
            elif c == "/help":
                print("  /model <id> | /list [search] | /tiers |")
                print("  /session <id> | /continue | /auto | /quit")
                continue
            elif c == "/model":
                if len(parts) < 2:
                    print(f"current model: {model} ({tier_of_model(model)})")
                    continue
                try:
                    model = resolve_model(parts[1], config, catalog)
                    print(f"model: {model} ({tier_of_model(model)})")
                except SystemExit:
                    pass
                continue
            elif c == "/list":
                search = parts[1] if len(parts) > 1 else None
                models = catalog_models()
                if search:
                    low = search.lower()
                    models = [m for m in models if low in m.lower()]
                for m in models[:60]:
                    mark = " (default)" if m == model else ""
                    print(f"  {m}{mark}")
                if len(models) > 60:
                    print(f"  ... ({len(models)} total)")
                continue
            elif c == "/tiers":
                tiers = {}
                for m in catalog_models():
                    tiers.setdefault(tier_of_model(m), []).append(m)
                for tier_name in sorted(tiers):
                    members = tiers[tier_name]
                    if members:
                        print(f"## {tier_name} ({len(members)})")
                        for m in members:
                            print(f"  {m}")
                continue
            elif c == "/session":
                session = parts[1] if len(parts) > 1 else None
                print(f"session: {session if session else 'fresh each turn'}")
                continue
            elif c == "/continue":
                continue_mode = True
                print("continue mode: on for this turn")
                continue
            elif c == "/auto":
                auto_approve = not auto_approve
                print(f"auto-approve: {auto_approve}")
                continue
            else:
                print(f"unknown command: {c}")
                continue
        cmd = build_run_cmd(model=model, session=session, continue_=continue_mode,
                            auto=auto_approve)
        run = OpenCodeRun(cmd, model, expand_prompt(prompt)).run()
        if run.error:
            print(f"[error] {run.error}", file=sys.stderr)
        else:
            answer = "".join(run.text)
            print(answer if answer else "[no text]")
        session = run.session_id or session
        continue_mode = False
    sys.exit(0)


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------

def build_parser():
    p = argparse.ArgumentParser(
        prog="cindy-opencode-adapter",
        description="Cindy adapter for the OpenCode harness (Pi-harness-compatible CLI).",
    )
    p.add_argument("--version", action="version", version=f"%(prog)s {ADAPTER_VERSION}")
    p.add_argument("--config-dir",
                   help="directory with config.json (default: <cwd>/.opencode-cindy, then bundled)")
    p.add_argument("-p", "--print", dest="print_mode", action="store_true",
                   help="run once, print the final answer to stdout, then exit (like pi --print)")
    p.add_argument("--mode", choices=["text", "json", "rpc"],
                   help='output interface: "json" streams JSONL events, "rpc" keeps the process alive')
    p.add_argument("-m", "--model", help="OpenCode model id or alias (default: free daily model)")
    p.add_argument("--list-models", nargs="?", const="", metavar="SEARCH",
                   help="list OpenCode models (optionally filtered by search), then exit")
    p.add_argument("-s", "--session", help="OpenCode session id to use or create")
    p.add_argument("-c", "--continue", dest="continue_", action="store_true",
                   help="continue the last OpenCode session")
    p.add_argument("--fork", action="store_true", help="fork the session before continuing")
    p.add_argument("--auto", action="store_true", help="auto-approve OpenCode permissions")
    p.add_argument("--thinking", help="thinking level: off, minimal, low, medium, high, xhigh, max")
    p.add_argument("--title", help="session title")
    p.add_argument("--archived", action="store_true",
                   help="create the session archived (useful for scripted/CI runs)")
    p.add_argument("-v", "--verbose", action="store_true",
                   help="print model, cost and token usage to stderr")
    p.add_argument("message", nargs="*", help="prompt (may be piped via stdin instead)")
    return p


def main(argv=None):
    # A Windows pipe or console is not UTF-8 by default.
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, "reconfigure"):
            stream.reconfigure(encoding="utf-8", errors="replace")
    parser = build_parser()
    args = parser.parse_args(argv)
    config = load_config(args.config_dir)

    if args.list_models is not None:
        models = catalog_models()
        low = (args.list_models or "").lower()
        if low:
            models = [m for m in models if low in m.lower()]
        print("# OpenCode models available to this adapter")
        print(f"# default: {config['defaultModel']}  ({tier_of_model(config['defaultModel'])})")
        print("# OpenCode-branded providers are listed by default.")
        print("# OPENCODE_HARNESS_PROVIDERS=\"lmstudio,openrouter\" adds others, \"all\" shows everything.\n")
        for tier_name in sorted({tier_of_model(m) for m in models}):
            members = [m for m in models if tier_of_model(m) == tier_name]
            print(f"## {tier_name} ({len(members)})")
            for m in members:
                print(f"  {m}")
        sys.exit(0)

    is_tty = sys.stdin.isatty() and sys.stdout.isatty()

    if args.mode == "rpc":
        cmd_rpc(args, config)
        return
    if args.mode == "json":
        cmd_json(args, config)
        return
    if args.print_mode or not is_tty:
        cmd_print(args, config)
        return

    cmd_interactive(config)


if __name__ == "__main__":
    main()
