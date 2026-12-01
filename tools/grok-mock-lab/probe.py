"""Capture sanitized ACP frames from a pinned Grok binary, without user auth."""

import argparse
from contextlib import contextmanager
import json
import os
from pathlib import Path
import re
import selectors
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote

from mock import model

ACP = ["agent", "--no-leader", "stdio"]
VERSION = "grok 1.0.92 (b06756fd6256)"
VENDOR_BUILD = re.compile(r"/Users/[\w.-]+/buildkite/builds/[\w/.-]+/([\w.-]+\.rhai)")
UUID = re.compile(r"\b[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}\b", re.I)
MISSING = "11111111-1111-4111-8111-111111111111"


class Lab:
    def __init__(self, binary, root):
        self.binary, self.root = binary, root
        self.cwd = root / "project"
        self.profile = root / "profile"
        self.env = {"HOME": str(root / "home"), "GROK_HOME": str(self.profile),
                    "TMPDIR": str(root / "tmp"), "PATH": "/usr/bin:/bin:/usr/sbin:/sbin"}
        for folder in (self.cwd, self.profile, Path(self.env["HOME"]), Path(self.env["TMPDIR"])):
            folder.mkdir()
        self.frames, self.ids = [], {}
        self.port = None
        self.mcp_script = None
        self.cwd_params = {"cwd": str(self.cwd), "mcpServers": []}
        self.version = subprocess.check_output(
            [str(binary), "--version"], cwd=self.cwd, env=self.env, timeout=45, text=True).strip()
        if self.version != VERSION:
            raise RuntimeError(f"expected {VERSION}, got {self.version}")

    def sanitize(self, value):
        if isinstance(value, str):
            for root in (self.root.resolve(), self.root):
                value = value.replace(str(root), "<lab>").replace(quote(str(root), safe=""), "<lab-encoded>")
            value = VENDOR_BUILD.sub(r"<vendor-build>/\1", value)
            value = value.replace("local-dummy-key", "<dummy-key>")
            if self.port is not None:
                value = value.replace(f"127.0.0.1:{self.port}", "127.0.0.1:<port>")
            if self.mcp_script is not None:
                value = value.replace(str(Path(sys.executable).resolve()), "<python>")
            def substitute(match):
                token = match[0]
                if token == MISSING:
                    return "<missing-session>"
                if token not in self.ids:
                    self.ids[token] = f"<uuid-{len(self.ids)+1}>"
                return self.ids[token]
            return UUID.sub(substitute, value)
        if isinstance(value, list):
            return [self.sanitize(item) for item in value]
        if isinstance(value, dict):
            return {k: "<host>" if k == "hostname" else
                    0 if k in {"agentTimestampMs", "streamStartMs", "turnStartMs"} else
                    self.sanitize(v) for k, v in value.items()}
        return value

    @contextmanager
    def agent(self, label, args=ACP):
        # Logs are disposable and never copied into fixtures.
        with (self.root / "stderr").open("ab") as stderr:
            process = subprocess.Popen([str(self.binary), "--no-auto-update", *args], cwd=self.cwd,
                                       env=self.env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                       stderr=stderr, start_new_session=True)
            try:
                with selectors.DefaultSelector() as poll:
                    poll.register(process.stdout, selectors.EVENT_READ)
                    yield Client(self, label, process, poll)
            finally:
                if process.poll() is None:
                    process.stdin.close()
                    try:
                        process.wait(timeout=3)
                    except subprocess.TimeoutExpired:
                        process.kill()
                        process.wait(timeout=5)
                process.stdin.close()
                process.stdout.close()

    def record(self, label, direction, message):
        self.frames.append({"connection": label, "direction": direction, "message": self.sanitize(message)})


class Client:
    def __init__(self, lab, label, process, poll):
        self.lab, self.label, self.process, self.poll = lab, label, process, poll
        self.buffer = b""
        self.sequence = 0
        self.on_request = None

    def send(self, body):
        frame = {"jsonrpc": "2.0", **body}
        self.lab.record(self.label, "to-cli", frame)
        self.process.stdin.write((json.dumps(frame) + "\n").encode())
        self.process.stdin.flush()

    def receive(self, deadline):
        while b"\n" not in self.buffer:
            if not self.poll.select(max(0, deadline - time.monotonic())):
                raise TimeoutError(f"{self.label}: no ACP frame before deadline")
            chunk = os.read(self.process.stdout.fileno(), 65536)
            if not chunk:
                raise EOFError(f"{self.label}: ACP stdout closed")
            self.buffer += chunk
        line, self.buffer = self.buffer.split(b"\n", 1)
        message = json.loads(line)
        self.lab.record(self.label, "from-cli", message)
        return message

    def start(self, method, params):
        self.sequence += 1
        self.send({"id": self.sequence, "method": method, "params": params})
        return self.sequence

    def finish(self, request_id, timeout=45):
        deadline = time.monotonic() + timeout
        while True:
            message = self.receive(deadline)
            if "method" in message:
                if "id" in message:
                    if not self.on_request:
                        raise RuntimeError(f"unexpected CLI request {message['method']}")
                    self.on_request(message)
            elif message.get("id") == request_id:
                return message
            else:
                raise RuntimeError(f"unexpected response ID {message.get('id')!r}")

    def call(self, method, params, timeout=45):
        return self.finish(self.start(method, params), timeout)

    def initialize(self):
        return result(self.call("initialize", {
            "protocolVersion": 1, "clientCapabilities": {}}))


def result(message):
    if "error" in message:
        raise RuntimeError(f"ACP {message['id']}: {message['error']}")
    return message["result"]


def clean(lab):
    with lab.agent("clean") as client:
        hello = client.initialize()
        assert hello["protocolVersion"] == 1
        assert [m["id"] for m in hello["authMethods"]] == ["grok.com"]
        assert hello["_meta"]["defaultAuthMethodId"] is None
        # No advertised cached_token. Never send authenticate in the clean run.
        params = {"sessionId": MISSING, **lab.cwd_params}
        new = client.call("session/new", lab.cwd_params)
        assert new["error"]["code"] == -32000 and new["error"]["message"] == "Authentication required"
        assert result(client.call("session/list", {"cwd": str(lab.cwd)}))["sessions"] == []
        for method in ("session/load", "session/resume"):
            response = client.call(method, params)
            assert response["error"]["data"]["code"] == "FS_NOT_FOUND"


def setup_model(lab, server):
    lab.port = server.server_address[1]
    (lab.profile / "config.toml").write_text(f"""
[models]
default = "lab"
max_retries = 0

[model.lab]
model = "lab"
base_url = "http://127.0.0.1:{lab.port}/v1"
api_backend = "chat_completions"
env_key = "GROK_LAB_MODEL_KEY"
supports_backend_search = false

[cli]
auto_update = false
""")
    lab.env["GROK_LAB_MODEL_KEY"] = "local-dummy-key"


def prompt(client, session, text, mode=None):
    params = {"sessionId": session, "prompt": [{"type": "text", "text": text}]}
    if mode is not None:
        params["_meta"] = {"mode": mode}
    return client.call("session/prompt", params)


def custom(lab):
    with model() as server:
        setup_model(lab, server)
        lab.mcp_script = lab.root / "mock.py"
        lab.mcp_script.write_bytes(Path(__file__).with_name("mock.py").read_bytes())
        lab.cwd_params["mcpServers"] = [{
            "name": "lab_mcp", "command": str(Path(sys.executable).resolve()),
            "args": [str(lab.mcp_script)], "env": []}]
        with lab.agent("custom") as client:
            hello = client.initialize()
            assert hello["_meta"]["defaultAuthMethodId"] == "xai.api_key"
            result(client.call("authenticate", {"methodId": "xai.api_key", "_meta": {"headless": True}}))
            session = result(client.call("session/new", lab.cwd_params, timeout=45))["sessionId"]
            plan_file = lab.profile / "sessions" / quote(str(lab.cwd), safe="") / session / "plan.md"
            plans = {"plan-draft": "# Lab plan\n- Check lab.\n",
                     "plan-revised": "# Lab plan\n- Check lab.\n- Add a test step.\n"}
            scenario = None
            decisions = []
            def answer(message):
                method, params = message["method"], message["params"]
                assert params["sessionId"] == session
                if method == "session/request_permission":
                    kinds = {o["kind"]: o["optionId"] for o in params["options"]}
                    tool_call = params["toolCall"]
                    if scenario == "mcp":
                        assert tool_call["rawInput"]["tool_name"] == "lab_mcp__lab_ping"
                    else:
                        assert scenario in {"deny", "allow"} and tool_call["kind"] == "edit"
                    kind = "reject_once" if scenario == "deny" else "allow_once"
                    decision = {"outcome": {"outcome": "selected", "optionId": kinds[kind]}}
                elif method == "_x.ai/ask_user_question":
                    assert scenario in {"choice", "free"}
                    question = params["questions"][0]["question"]
                    answer_text = "Blue" if scenario == "choice" else "Sea green"
                    decision = {"outcome": "accepted", "answers": {question: answer_text}, "annotations": {}}
                elif method == "_x.ai/exit_plan_mode":
                    assert params["planContent"].strip() == plans[scenario].strip()
                    decision = ({"outcome": "cancelled", "feedback": "Add a test step."}
                                if scenario == "plan-draft" else {"outcome": "approved"})
                else:
                    raise RuntimeError(f"unexpected CLI request {method}")
                decisions.append(scenario)
                client.send({"id": message["id"], "result": decision})
            client.on_request = answer

            for scenario in ("mcp", "second", "deny", "allow", "choice", "free"):
                stop = result(prompt(client, session, f"lab:{scenario}"))
                assert stop["stopReason"] == ("cancelled" if scenario == "deny" else "end_turn")
            assert decisions == ["mcp", "deny", "allow", "choice", "free"]
            assert not (lab.cwd / "deny.txt").exists()
            assert (lab.cwd / "allow.txt").read_text() == "allowed"

            mode = {"sessionId": session, "modeId": "plan"}
            result(client.call("session/set_mode", mode))
            unknown = client.call("session/set_config_option", {
                "sessionId": session, "configId": "mode", "value": "plan"})
            assert unknown["error"]["code"] == -32602
            # shortcut: seed a scratch plan instead of depending on model-generated edits.
            for scenario, markdown in plans.items():
                plan_file.write_text(markdown)
                assert result(prompt(client, session, f"lab:{scenario}", mode="plan"))["stopReason"] == "end_turn"
            assert decisions[-2:] == ["plan-draft", "plan-revised"]
            result(client.call("session/set_mode", mode))
            result(client.call("session/set_mode", {**mode, "modeId": "default"}))

            done = client.start("session/prompt", {
                "sessionId": session, "prompt": [{"type": "text", "text": "lab:cancel"}]})
            deadline = time.monotonic() + 10
            while not any("lab:cancel" in p for p in server.requests):
                if time.monotonic() > deadline:
                    raise TimeoutError("mock backend did not get the prompt to cancel")
                time.sleep(0.01)
            client.send({"method": "session/cancel", "params": {"sessionId": session}})
            try:
                assert result(client.finish(done))["stopReason"] == "cancelled"
            finally:
                server.cancel_released.set()
            result(client.call("session/close", {"sessionId": session}))
        with lab.agent("restart") as client:
            client.initialize()
            resumed = result(client.call("session/resume", {"sessionId": session, **lab.cwd_params}))
            assert resumed["_meta"]["sessionId"] == session
            assert resumed["_meta"]["x.ai/session/turnCount"] >= 2
            assert result(prompt(client, session, "lab:after-restart"))["stopReason"] == "end_turn"
        saw = json.dumps(lab.frames)
        assert all(text in saw for text in (
            "lab-mcp-ok", "current_mode_update", "agent_message_chunk", "tool_call_update",
            "PermissionRejected", "Sea green", "_x.ai/session/prompt_complete"))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path, help="official pinned Grok 1.0.92 executable")
    parser.add_argument("--custom", action="store_true", help="test the documented loopback custom model")
    args = parser.parse_args()
    # Short macOS path, also suitable for a Unix-domain leader socket.
    with tempfile.TemporaryDirectory(prefix="grok-lab-", dir="/tmp") as directory:
        lab = Lab(args.binary.resolve(strict=True), Path(directory))
        try:
            (custom if args.custom else clean)(lab)
        finally:
            for frame in lab.frames:
                print(json.dumps(frame, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    main()
