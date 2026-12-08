"""Persistent isolated Codex app-server client; self-test only uses localhost.

No real credentials are read. To use against an authorized endpoint, supply an
environment variable name and a child_env mapping from the supervising runner.
"""
from __future__ import annotations

import collections
import http.server
import json
import os
import pathlib
import queue
import shutil
import subprocess
import tempfile
import threading
import time

def find_codex_cli():
    configured = os.environ.get("CODEX_TEST_CLI")
    if configured:
        candidate = pathlib.Path(configured).expanduser()
        if not candidate.is_file():
            raise FileNotFoundError("CODEX_TEST_CLI must point to an existing Codex JavaScript CLI file (codex.js)")
        return candidate.resolve()

    package_cli = pathlib.Path("@openai") / "codex" / "bin" / "codex.js"
    launcher = shutil.which("codex")
    if launcher:
        launcher_path = pathlib.Path(launcher)
        resolved = launcher_path.resolve()
        candidates = [resolved] if resolved.suffix.lower() == ".js" else []
        for directory in (launcher_path.parent, resolved.parent):
            candidates.extend((directory / "node_modules" / package_cli,
                               directory.parent / "lib" / "node_modules" / package_cli))
        for candidate in candidates:
            if candidate.is_file():
                return candidate.resolve()

    npm = shutil.which("npm")
    if npm:
        try:
            result = subprocess.run(
                [npm, "root", "--global"], capture_output=True, text=True,
                encoding="utf-8", errors="replace", timeout=10, check=True,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            candidate = pathlib.Path(result.stdout.strip()) / package_cli
            if candidate.is_file():
                return candidate.resolve()
        except (OSError, subprocess.SubprocessError):
            pass
    raise FileNotFoundError(
        "Codex JavaScript CLI was not found. Install @openai/codex with npm, "
        "or set CODEX_TEST_CLI to the full path of its bin/codex.js file."
    )


CLI = find_codex_cli()


class AppServer:
    def __init__(self, base_url, model="gpt-5", provider="probe", env_key=None, child_env=None):
        self.temp = tempfile.TemporaryDirectory(prefix="codex-appserver-probe-")
        self.root = pathlib.Path(self.temp.name)
        self.cwd = self.root / "empty-workspace"
        self.cwd.mkdir()
        isolated_home = self.root / "isolated-codex-home"
        isolated_home.mkdir()
        # This changes only the launched child's actual Codex config location.
        # It never overwrites the invoking process's environment or user config.
        env = os.environ.copy()
        env.update(child_env or {})
        env["CODEX_HOME"] = str(isolated_home)
        config = {
            "model": model,
            "model_provider": provider,
            "model_context_window": 128000,
            "model_auto_compact_token_limit": 100000,
            "model_post_turn_compact_threshold_percent": 0,
            "model_reasoning_effort": "low",
            "model_reasoning_summary": "none",
            "approval_policy": "never",
            "sandbox_mode": "read-only",
            "web_search": "disabled",
            "include_apps_instructions": False,
            "include_collaboration_mode_instructions": False,
            "include_permissions_instructions": False,
            "suppress_unstable_features_warning": True,
            f"model_providers.{provider}.name": "Isolated turn limit test",
            f"model_providers.{provider}.base_url": base_url,
            f"model_providers.{provider}.wire_api": "responses",
            f"model_providers.{provider}.requires_openai_auth": False,
            f"model_providers.{provider}.request_max_retries": 0,
            f"model_providers.{provider}.stream_max_retries": 0,
        }
        if env_key:
            config[f"model_providers.{provider}.env_key"] = env_key
        for feature in (
            "shell_tool", "unified_exec", "apply_patch_freeform", "view_image",
            "image_generation", "multi_agent", "multi_agent_v2", "js_repl",
            "apps", "connectors", "plugins", "remote_plugin", "memories",
            "memory_tool", "code_mode", "code_mode_host", "browser_use",
            "computer_use", "in_app_browser", "goals", "skill_search",
            "remote_models", "api_key_model_discovery", "responses_websockets",
            "responses_websockets_v2", "restored_history_prewarm", "async_compaction",
            "statsig_gates", "daemon_auto_start", "hooks", "codex_hooks",
            "shell_snapshot", "workspace_dependencies", "tool_suggest",
            "default_mode_request_user_input", "collaboration_modes",
            "request_permissions", "request_permissions_tool",
        ):
            config[f"features.{feature}"] = False
        config["features.skip_host_skill_discovery"] = True
        args = ["node", str(CLI), "app-server", "--stdio"]
        for key, value in config.items():
            args.extend(["-c", key + "=" + json.dumps(value, ensure_ascii=False)])
        self.process = subprocess.Popen(
            args, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            cwd=str(self.cwd), env=env,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        self.incoming = queue.Queue()
        self.pending = collections.deque()
        self.stderr_tail = collections.deque(maxlen=30)
        self.next_id = 1
        self.model = model
        self.provider = provider
        threading.Thread(target=self._read_stdout, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()

    def _read_stdout(self):
        for line in self.process.stdout:
            try:
                self.incoming.put(json.loads(line))
            except ValueError:
                pass
        self.incoming.put({"_eof": True})

    def _read_stderr(self):
        for line in self.process.stderr:
            self.stderr_tail.append(line.rstrip())

    def send(self, message):
        self.process.stdin.write(json.dumps(message, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def _next(self, timeout):
        try:
            message = self.incoming.get(timeout=max(timeout, 0.01))
        except queue.Empty as exc:
            raise TimeoutError("app-server message timeout") from exc
        if message.get("_eof"):
            raise RuntimeError("app-server exited: " + "\n".join(self.stderr_tail))
        if "method" in message and "id" in message:
            # A model call must not invoke a client-owned tool or approval flow.
            self.send({"id": message["id"], "error": {"code": -32601, "message": "Tools unavailable in test"}})
        return message

    def rpc(self, method, params, timeout=60):
        request_id = self.next_id
        self.next_id += 1
        self.send({"id": request_id, "method": method, "params": params})
        end = time.monotonic() + timeout
        while time.monotonic() < end:
            message = self._next(end - time.monotonic())
            if message.get("id") == request_id and "method" not in message:
                if "error" in message:
                    raise RuntimeError(f"{method}: {message['error']}")
                return message.get("result")
            self.pending.append(message)
        raise TimeoutError(method)

    def start(self, instructions="Follow the latest user request. Reply tersely. Do not call tools. When asked to compact, preserve the remembered marker."):
        initialized = self.rpc("initialize", {
            "clientInfo": {"name": "codex_turn_limit_probe", "version": "1.0"},
            "capabilities": {"experimentalApi": True},
        })
        self.send({"method": "initialized", "params": {}})
        started = self.rpc("thread/start", {
            "model": self.model, "modelProvider": self.provider,
            "cwd": str(self.cwd), "ephemeral": True,
            "baseInstructions": instructions, "developerInstructions": "",
            "sandbox": "read-only", "approvalPolicy": "never",
            "dynamicTools": [], "environments": [], "selectedCapabilityRoots": [],
        })
        self.thread_id = started["thread"]["id"]
        return initialized, started

    def wait_turn(self, turn_id=None, timeout=180):
        end = time.monotonic() + timeout
        events = []
        while time.monotonic() < end:
            message = self.pending.popleft() if self.pending else self._next(end - time.monotonic())
            events.append(message)
            if message.get("method") == "turn/completed":
                params = message.get("params", {})
                turn = params.get("turn", {})
                if params.get("threadId") == self.thread_id and (turn_id is None or turn.get("id") == turn_id):
                    return turn, events
        raise TimeoutError("turn/completed")

    def turn(self, text, timeout=180):
        result = self.rpc("turn/start", {
            "threadId": self.thread_id,
            "input": [{"type": "text", "text": text}],
            "effort": "low", "summary": "none", "environments": [],
        })
        return self.wait_turn(result["turn"]["id"], timeout)

    def compact(self, timeout=180):
        self.rpc("thread/compact/start", {"threadId": self.thread_id})
        return self.wait_turn(timeout=timeout)

    def close(self):
        try:
            self.process.stdin.close()
            self.process.wait(timeout=10)
        except (BrokenPipeError, subprocess.TimeoutExpired):
            self.process.terminate()
            self.process.wait(timeout=10)
        try:
            self.temp.cleanup()
        except PermissionError:
            pass


def localhost_probe():
    requests = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_POST(self):
            body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
            metadata = body.get("client_metadata", {})
            turn_meta = metadata.get("x-codex-turn-metadata", "{}")
            turn_meta = json.loads(turn_meta) if isinstance(turn_meta, str) else turn_meta
            compact = turn_meta.get("request_kind") == "compaction"
            inputs = body.get("input", [])
            compact = compact or "CONTEXT CHECKPOINT COMPACTION" in json.dumps(inputs[-1:] if isinstance(inputs, list) else inputs)
            requests.append({
                "path": self.path, "session_id": metadata.get("session_id"),
                "window_id": metadata.get("x-codex-window-id"),
                "input_count": len(inputs), "compaction": compact,
                "tool_names": [x.get("name", x.get("type")) for x in body.get("tools", [])],
                "instructions_chars": len(body.get("instructions", "")),
            })
            rid = "resp_probe_" + str(len(requests))
            text = "The test marker is TEST_MARKER. Continue the task." if compact else "OK"
            item = {"id": "msg_" + rid, "type": "message", "role": "assistant", "status": "completed", "content": [{"type": "output_text", "text": text, "annotations": []}]}
            events = [
                {"type": "response.created", "response": {"id": rid, "status": "in_progress"}},
                {"type": "response.output_item.added", "output_index": 0, "item": {**item, "status": "in_progress", "content": []}},
                {"type": "response.output_text.delta", "item_id": item["id"], "output_index": 0, "content_index": 0, "delta": text},
                {"type": "response.output_item.done", "output_index": 0, "item": item},
                {"type": "response.completed", "response": {"id": rid, "status": "completed", "output": [item], "usage": {"input_tokens": 10, "output_tokens": 2, "total_tokens": 12}}},
            ]
            payload = "".join("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n" for event in events).encode()
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.send_header("Content-Length", str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)

    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    client = AppServer(f"http://127.0.0.1:{server.server_port}/v1")
    try:
        initialized, started = client.start()
        print(json.dumps({"initialized": initialized, "thread_id": client.thread_id}), flush=True)
        for text in ("Remember TEST_MARKER and reply OK.", "Reply OK."):
            turn, events = client.turn(text)
            print(json.dumps({"turn_status": turn.get("status"), "events": [e.get("method") for e in events if e.get("method") in ("error", "thread/tokenUsage/updated", "turn/completed")]}), flush=True)
        turn, events = client.compact()
        print(json.dumps({"compact_status": turn.get("status"), "event_methods": list(dict.fromkeys(e.get("method") for e in events))}), flush=True)
        turn, events = client.turn("Reply OK.")
        print(json.dumps({"post_compact_status": turn.get("status"), "requests": requests}), flush=True)
    finally:
        client.close()
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    localhost_probe()
