"""Loopback custom model and stdio MCP fixtures. Never replay ACP here."""

from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import sys
import threading


class Model(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if self.path != "/v1/models":
            self.send_error(404)
            return
        body = json.dumps({"object": "list", "data": [{"id": "lab", "object": "model"}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        if self.path != "/v1/chat/completions":
            self.send_error(404)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if request.get("model") != "lab":
            self.send_error(400, "Expected the local model")
            return
        messages = request["messages"]
        tools = {x["function"]["name"]: x["function"] for x in request.get("tools", [])}
        user = max((i for i, m in enumerate(messages) if m["role"] == "user"
                    and "lab:" in json.dumps(m.get("content"))), default=-1)
        prompt = json.dumps(messages[user].get("content", "")) if user >= 0 else ""
        after = messages[user+1:]
        seen_tools = [m["id"] for m in after if m["role"] == "assistant"
                      for m in (m.get("tool_calls") or [])]
        self.server.requests.append(prompt)
        follow = self.tool_step(prompt, len(seen_tools)) if tools else None
        call = None
        if follow:
            marker, stage, name, args = follow
            if name not in tools:
                self.send_error(400, f"Tool not advertised: {name}")
                return
            call = {"index": 0, "id": f"call_lab_{marker}_{stage}", "type": "function",
                    "function": {"name": name, "arguments": json.dumps(args)}}
        if "lab:cancel" in prompt:
            self.server.cancel_released.wait(15)
        chunks = ([{"role": "assistant", "tool_calls": [call]}] if call else
                  [{"role": "assistant", "content": "lab "}, {"content": "reply"}])
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        try:
            for delta, reason in [*((d, None) for d in chunks),
                                  ({}, "tool_calls" if call else "stop")]:
                data = {"id": "lab-completion", "object": "chat.completion.chunk", "created": 1,
                        "model": "lab", "choices": [{"index": 0, "delta": delta,
                                                     "finish_reason": reason}]}
                self.wfile.write(f"data: {json.dumps(data)}\n\n".encode())
                self.wfile.flush()
            self.wfile.write(b"data: [DONE]\n\n")
        except (BrokenPipeError, ConnectionResetError):
            pass

    def tool_step(self, prompt, stage):
        steps = {
            "mcp": [("search_tool", {"query": "lab_ping"}),
                    ("use_tool", {"tool_name": "lab_mcp__lab_ping", "tool_input": {}})],
            "deny": [("write", {"file_path": "deny.txt", "content": "denied"})],
            "allow": [("write", {"file_path": "allow.txt", "content": "allowed"})],
        }
        question = {"questions": [{
            "question": "Which color?", "header": "Color", "multiSelect": False,
            "options": [{"label": "Blue", "description": "Blue color"},
                        {"label": "Red", "description": "Red color"}]}]}
        for kind in ("choice", "free"):
            steps[kind] = [("ask_user_question", question)]
        for revision in ("plan-draft", "plan-revised"):
            steps[revision] = [("exit_plan_mode", {})]
        for marker, commands in steps.items():
            if f"lab:{marker}" in prompt:
                return (marker, stage, *commands[stage]) if stage < len(commands) else None
        return None


@contextmanager
def model():
    with ThreadingHTTPServer(("127.0.0.1", 0), Model) as server:
        server.requests = []
        server.cancel_released = threading.Event()
        worker = threading.Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield server
        finally:
            server.cancel_released.set()
            server.shutdown()
            worker.join()


def mcp():
    for line in sys.stdin:
        message = json.loads(line)
        if "id" not in message:
            continue
        method = message["method"]
        if method == "initialize":
            reply = {"protocolVersion": message["params"]["protocolVersion"],
                     "capabilities": {"tools": {}}, "serverInfo": {"name": "lab", "version": "1"}}
        elif method == "tools/list":
            reply = {"tools": [{"name": "lab_ping", "description": "Return a fixed lab marker",
                               "inputSchema": {"type": "object", "properties": {}}}]}
        elif method == "tools/call" and message["params"]["name"] == "lab_ping":
            reply = {"content": [{"type": "text", "text": "lab-mcp-ok"}]}
        else:
            reply = {"error": {"code": -32601, "message": "Method not found"}}
            print(json.dumps({"jsonrpc": "2.0", "id": message["id"], **reply}), flush=True)
            continue
        print(json.dumps({"jsonrpc": "2.0", "id": message["id"], "result": reply}), flush=True)


if __name__ == "__main__":
    mcp()
