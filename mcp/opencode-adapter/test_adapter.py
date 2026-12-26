"""Checks for adapter.py with a stand-in for the OpenCode CLI. No model is called."""

import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import adapter  # noqa: E402

CATALOG = ["opencode/mini-free", "opencode-go/kimi"]


class Adapter(unittest.TestCase):
    def setUp(self):
        self.calls = []

        def run(cmd, **kwargs):
            self.calls.append((cmd, kwargs))
            event = {"type": "text", "part": {"text": "Kúpeľňa"}}
            return subprocess.CompletedProcess(cmd, 0, json.dumps(event), "")

        for patch in (mock.patch.object(adapter.subprocess, "run", run),
                      mock.patch.object(adapter, "_catalog", CATALOG),
                      mock.patch.object(adapter, "OPENCODE_BIN", "/bin/opencode")):
            patch.start()
            self.addCleanup(patch.stop)

    def main(self, *argv, stdin=""):
        out = io.StringIO()
        with mock.patch.object(sys, "stdin", io.StringIO(stdin)), contextlib.redirect_stdout(out), \
                self.assertRaises(SystemExit) as stop:
            adapter.main(list(argv))
        return stop.exception.code, out.getvalue()

    def test_every_provider_is_listed(self):
        _, out = self.main("--list-models")
        for model in CATALOG:
            self.assertIn(model, out)

    def test_piped_text_is_never_expanded(self):
        with tempfile.TemporaryDirectory() as folder:
            secret = os.path.join(folder, "secret.txt")
            with open(secret, "w", encoding="utf-8") as fh:
                fh.write("hidden")
            self.main("--print", stdin=f"@dataclass @{secret}")
            self.assertEqual(self.calls[-1][0][-1], f"@dataclass @{secret}")
            self.main("--print", f"look at @{secret} and me@example.test")
            self.assertIn("hidden", self.calls[-1][0][-1])
            self.assertIn("me@example.test", self.calls[-1][0][-1])

    def test_thinking_level_becomes_a_variant(self):
        cmd = adapter.build_run_cmd(model="opencode/a", thinking="high")
        self.assertIn("opencode/a#high", cmd)
        self.assertNotIn("--thinking", adapter.build_run_cmd(model="opencode/a", thinking="off"))

    def test_a_cmd_shim_never_sees_the_prompt_as_an_argument(self):
        prompt = 'x" & calc & "'
        adapter.OpenCodeRun(["C:/npm/opencode.CMD", "run"], prompt=prompt).run()
        cmd, kwargs = self.calls[-1]
        self.assertNotIn(prompt, cmd)
        self.assertEqual(kwargs["input"], prompt)
        refused = adapter.OpenCodeRun(["C:/npm/opencode.cmd", "run", "--title", "a & calc"], prompt="x").run()
        self.assertTrue(refused.error)
        self.assertEqual(len(self.calls), 1)

    def test_nearer_config_wins(self):
        with tempfile.TemporaryDirectory() as folder:
            with open(os.path.join(folder, "config.json"), "w", encoding="utf-8") as fh:
                json.dump({"defaultModel": "opencode-go/kimi"}, fh)
            self.assertEqual(adapter.load_config(folder)["defaultModel"], "opencode-go/kimi")

    def test_rpc_survives_bad_requests(self):
        requests = ["[]", '{"id":1,"type":"prompt","prompt":"x","model":"nothing"}',
                    '{"id":2,"type":"prompt","prompt":"x","model":"kimi"}', '{"id":3,"type":"shutdown"}']
        with contextlib.redirect_stderr(io.StringIO()):
            code, out = self.main("--mode", "rpc", stdin="\n".join(requests) + "\n")
        answers = [json.loads(line) for line in out.splitlines()]
        self.assertEqual(code, 0)
        self.assertEqual([(a.get("id"), a["type"]) for a in answers[1:]], [
            (None, "error"), (1, "error"), (2, "response"), (2, "text"), (2, "end"), (3, "response")])
        self.assertEqual(answers[4]["text"], "Kúpeľňa")


if __name__ == "__main__":
    unittest.main()
