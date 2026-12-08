"""Offline compaction regressions: installed Codex -> portable Magpie -> localhost.

No production configuration or credentials are read. The upstream is a local
Responses fixture, while both clients are the installed real executables.
Run with --scenario fresh, history-takeover, or model-items. All scenarios
exercise a disposable copy of the complete plugin package supplied by --plugin.
"""
from __future__ import annotations

import argparse
import collections
import hashlib
import http.client
import http.server
import importlib.util
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import time
import traceback


ROOT = Path(__file__).resolve().parents[1]
PROVIDER = "chatflowsai"
MODEL = "gpt-6-astra"
THRESHOLD = 100
MODEL_ITEM_LIMIT = 10
MARKER = f"OFFLINE_{THRESHOLD}_TURN_MEMORY_MARKER"
HIDDEN = getattr(subprocess, "CREATE_NO_WINDOW", 0)
PLUGIN_FILES = ("package.json", "session-turn-limit.hooks.mjs", "session-turn-limit.middleware.mjs")


def load_client():
    path = Path(__file__).with_name("codex_protocol_probe.py")
    spec = importlib.util.spec_from_file_location("codex_protocol_probe", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.AppServer, module.CLI


def plugin_hashes(plugin: Path):
    return {name: hashlib.sha256((plugin / name).read_bytes()).hexdigest() for name in PLUGIN_FILES}


def ensure_within(path: Path, parent: Path):
    resolved, root = path.resolve(), parent.resolve()
    if resolved == root or root not in resolved.parents:
        raise AssertionError(f"Cleanup path is outside the isolated parent: {resolved}")
    return resolved


def remove_isolated(path: Path, parent: Path, prefix: str):
    resolved = ensure_within(path, parent)
    if not resolved.name.startswith(prefix) or resolved.parent != parent.resolve():
        raise AssertionError(f"Unexpected temporary directory: {resolved}")
    for attempt in range(10):
        try:
            shutil.rmtree(resolved)
            return
        except PermissionError:
            if attempt == 9:
                raise
            time.sleep(0.2)


def compact_request(body):
    metadata = body.get("client_metadata", {})
    value = metadata.get("x-codex-turn-metadata", {})
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            value = {}
    if isinstance(value, dict) and (value.get("request_kind") == "compaction" or isinstance(value.get("compaction"), dict)):
        return True
    inputs = body.get("input", [])
    latest = inputs[-1:] if isinstance(inputs, list) else inputs
    return "CONTEXT CHECKPOINT COMPACTION" in json.dumps(latest)


def stream_reply(number: int, text: str, compact: bool, multiple_items: bool):
    rid = f"resp_offline_{THRESHOLD}_{number}"
    outputs = []
    # Multiple assistant items must still count as one successful model call.
    texts = ["Fixture progress message.", text] if not compact and multiple_items else [text]
    events = [{"type": "response.created", "response": {"id": rid, "object": "response", "status": "in_progress"}}]
    for index, output_text in enumerate(texts):
        item = {"id": f"msg_offline_{THRESHOLD}_{number}_{index}", "type": "message", "role": "assistant", "status": "completed",
                "phase": "final_answer" if index == len(texts) - 1 else "commentary",
                "content": [{"type": "output_text", "text": output_text, "annotations": []}]}
        outputs.append(item)
        events.extend([
            {"type": "response.output_item.added", "output_index": index, "item": {**item, "status": "in_progress", "content": []}},
            {"type": "response.output_text.delta", "item_id": item["id"], "output_index": index, "content_index": 0, "delta": output_text},
            {"type": "response.output_item.done", "output_index": index, "item": item},
        ])
    usage = {"input_tokens": 10000, "output_tokens": 5, "total_tokens": 10005}
    response = {"id": rid, "object": "response", "created_at": 1, "status": "completed", "model": MODEL,
                "error": None, "output": outputs, "usage": usage}
    events.append({"type": "response.completed", "response": response})
    return "".join(f"event: {event['type']}\ndata: {json.dumps(event)}\n\n" for event in events).encode()


def run(plugin: Path, binary: Path, report: dict, scenario: str):
    assert plugin.is_dir(), "The compaction regressions require the complete plugin package"
    report["plugin_sha256_start"] = plugin_hashes(plugin)
    report["plugin_sha256"] = dict(report["plugin_sha256_start"])
    normal_boundary = MODEL_ITEM_LIMIT // 2 if scenario == "model-items" else THRESHOLD
    # Leave turnLimit unset to exercise the shipped 100-request default.
    # Multiple assistant items per reply must not mask that request boundary.
    options = {"modelItemLimit": MODEL_ITEM_LIMIT if scenario == "model-items" else 10000}
    report.update({"scenario": scenario, "plugin_options": options,
                   "expected_normal_before_compaction": normal_boundary})
    parent = Path(tempfile.gettempdir()).resolve()
    directory = Path(tempfile.mkdtemp(prefix="magpie-autocompact-e2e-", dir=parent))
    portable, profile = directory / "portable", directory / "profile"
    (portable / "data").mkdir(parents=True)
    profile.mkdir()
    isolated_binary = portable / ("magpie.exe" if os.name == "nt" else "magpie")
    shutil.copy2(binary, isolated_binary)
    (portable / ".portable").write_text("", encoding="utf-8")
    isolated_plugin = directory / "plugin"
    # Native hooks persist their counters next to the package by default.
    # Register a disposable copy so the test never reads or writes live state.
    shutil.copytree(plugin, isolated_plugin, ignore=shutil.ignore_patterns(
        "test", "live-test", "state", "backups", "node_modules", ".git", "__pycache__"))
    requests = report["requests"] = []
    mock_errors = report["mock_errors"] = []
    gateway = client = server = None
    gateway_tail = collections.deque(maxlen=30)
    env = {k: v for k, v in os.environ.items() if not k.startswith("MAGPIE_")}
    env.update({
        "USERPROFILE": str(profile), "APPDATA": str(profile / "AppData" / "Roaming"),
        "LOCALAPPDATA": str(profile / "AppData" / "Local"), "XDG_CONFIG_HOME": str(profile / ".config"),
        "XDG_CACHE_HOME": str(profile / ".cache"), "XDG_STATE_HOME": str(profile / ".state"),
        "MAGPIE_NO_ACCOUNTS": "1", "MAGPIE_TEST_SANDBOX": str(profile),
    })
    bun_candidates = [Path(os.environ["MAGPIE_TEST_BUN"])] if os.environ.get("MAGPIE_TEST_BUN") else [
        binary.parent / "data" / "cache" / "bun" / "1.4.5" / "magpie-bun.exe",
        binary.parent / "data" / "cache" / "bun" / "1.4.4" / "magpie-bun.exe",
    ]
    for candidate in bun_candidates:
        if candidate.is_file():
            env["MAGPIE_BUN"] = str(candidate)
            break

    def cli(*args):
        result = subprocess.run([str(isolated_binary), *map(str, args)], cwd=portable, env=env,
                                capture_output=True, text=True, encoding="utf-8", errors="replace",
                                timeout=30, creationflags=HIDDEN)
        if result.returncode:
            raise RuntimeError(f"Isolated Magpie {args[:2]} failed: {(result.stdout + result.stderr)[-5000:]}")
        return result.stdout

    def install_plugin():
        cli("plugin", "add", isolated_plugin)
        cli("plugin", "options", isolated_plugin, json.dumps(options))

    def counter_attempts():
        # This directory belongs only to the disposable copy created above.
        return sorted(json.loads(state.read_text(encoding="utf-8"))["attempts"]
                      for state in (isolated_plugin / "state").glob("*.json"))

    def stop_gateway(process):
        if process is not None and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=10)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)

    def start_gateway(port):
        process = subprocess.Popen([str(isolated_binary), "serve"], cwd=portable, env=env,
                                   stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                                   encoding="utf-8", errors="replace", creationflags=HIDDEN)

        def read_gateway():
            for line in process.stdout:
                gateway_tail.append(line.rstrip())

        threading.Thread(target=read_gateway, daemon=True).start()
        try:
            for _ in range(100):
                if process.poll() is not None:
                    raise RuntimeError("Isolated Magpie exited before ready: " + "\n".join(gateway_tail))
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=0.5)
                try:
                    connection.request("GET", "/v1/models")
                    response = connection.getresponse()
                    response.read()
                    if response.status == 200:
                        return process
                except OSError:
                    pass
                finally:
                    connection.close()
                time.sleep(0.1)
            raise TimeoutError("Isolated Magpie readiness check timed out")
        except BaseException:
            stop_gateway(process)
            raise

    class Handler(http.server.BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def do_GET(self):
            data = json.dumps({"object": "list", "data": [{"id": MODEL, "object": "model", "owned_by": "local-fixture"}]}).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length", 0))))
                assert "__magpie_turn_limit" not in body, "Private counter marker leaked to the upstream"
                metadata = body.get("client_metadata", {})
                inputs = body.get("input", [])
                compact = compact_request(body) or self.path.rstrip("/").endswith("/compact")
                number = len(requests) + 1
                multiple_items = scenario == "model-items" or number % 4 == 0
                row = {"number": number, "compaction": compact, "path": self.path,
                       "session_id": metadata.get("session_id"), "window_id": metadata.get("x-codex-window-id"),
                       "input_items": len(inputs) if isinstance(inputs, list) else 0,
                       "assistant_items": sum(isinstance(item, dict) and item.get("role") == "assistant" for item in inputs) if isinstance(inputs, list) else 0,
                       "marker_in_input": MARKER in json.dumps(body), "reported_input_tokens": 10000,
                       "response_output_items": 2 if not compact and multiple_items else 1,
                       "counter_attempts": counter_attempts()}
                requests.append(row)
                if number > normal_boundary + 13:
                    raise AssertionError("Unexpected request loop exceeded the offline test budget")
                # Return the marker only when the actual request retained it.
                text = f"Remembered marker: {MARKER}. Continue the pending task." if compact else (MARKER if number > normal_boundary else "OK")
                if number > normal_boundary and not row["marker_in_input"]:
                    text = "MARKER_MISSING"
                data = stream_reply(number, text, compact, multiple_items)
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)
            except Exception as exc:
                mock_errors.append(f"{type(exc).__name__}: {exc}")
                self.send_error(500, "Local fixture failure")

    try:
        report["isolated_plugin_sha256"] = plugin_hashes(isolated_plugin)
        assert report["isolated_plugin_sha256"] == report["plugin_sha256_start"], "Plugin files changed while creating the isolated copy"
        report["versions"] = {"magpie": cli("--version").strip()}
        data_path = cli("data").lower().replace("\\", "/")
        assert str(portable / "data").lower().replace("\\", "/") in data_path, "Magpie portable data path was not isolated"
        if scenario != "history-takeover":
            install_plugin()
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        cli("provider", "add", PROVIDER, f"id={PROVIDER}", f"responses=http://127.0.0.1:{server.server_port}/v1",
            "key=offline-fixture-only", f"models={MODEL}", "list=off", "errors=pass", "patience=off", "socket=off", "codex=as-sent")
        with socket.socket() as reservation:
            reservation.bind(("127.0.0.1", 0))
            gateway_port = reservation.getsockname()[1]
        env["MAGPIE_ADDR"] = f"127.0.0.1:{gateway_port}"
        gateway = start_gateway(gateway_port)
        AppServer, codex_cli = load_client()
        version_result = subprocess.run(["node", str(codex_cli), "--version"], cwd=profile,
                                        env={**env, "CODEX_HOME": str(profile / "codex-version")},
                                        capture_output=True, text=True, encoding="utf-8", errors="replace",
                                        timeout=30, check=True, creationflags=HIDDEN)
        report["versions"]["codex"] = version_result.stdout.strip()
        client = AppServer(f"http://127.0.0.1:{gateway_port}/v1", model=f"{PROVIDER}/{MODEL}")
        client.start()
        report["thread_id"] = client.thread_id
        report["turns"] = turns = []
        for number in range(1, normal_boundary + 3):
            if scenario == "history-takeover" and number == THRESHOLD:
                assert counter_attempts() == [], "The takeover fixture already has a counter"
                # Restart only this test's gateway to avoid relying on a timed
                # hot reload. The same Codex process, thread, and window survive.
                stop_gateway(gateway)
                gateway = None
                install_plugin()
                gateway = start_gateway(gateway_port)
                report["plugin_installed_after_normal_requests"] = THRESHOLD - 1
                print(json.dumps({"event": "offline_history_takeover", "completed_requests": THRESHOLD - 1}), flush=True)
            prompt = f"Remember the exact marker {MARKER}. Reply only OK." if number == 1 else ("Reply with only the memory marker." if number > normal_boundary else "Reply only OK.")
            turn, events = client.turn(prompt, timeout=60)
            messages = [event.get("params", {}).get("item", {}).get("text", "") for event in events
                        if event.get("method") == "item/completed" and event.get("params", {}).get("item", {}).get("type") == "agentMessage"]
            compacted = any(event.get("method") == "thread/compacted" or
                            (event.get("method") == "item/completed" and event.get("params", {}).get("item", {}).get("type") == "contextCompaction")
                           for event in events)
            row = {"number": number, "status": turn.get("status"), "compacted": compacted,
                   "upstream_requests": len(requests), "marker_returned": MARKER in "\n".join(messages)}
            turns.append(row)
            assert turn.get("status") == "completed", f"Turn {number} failed: {turn.get('error')}"
            if number < normal_boundary:
                assert not compacted, f"Compacted too early at turn {number}"
                assert len(requests) == number, f"Unexpected extra request before boundary at turn {number}"
            if number in (1, 25, 50, 75, normal_boundary - 1, normal_boundary, normal_boundary + 1, normal_boundary + 2):
                print(json.dumps({"event": "offline_progress", **row}), flush=True)
        assert not mock_errors, mock_errors
        compact_rows = [row for row in requests if row["compaction"]]
        assert len(compact_rows) == 1, f"Expected one native compaction, found {len(compact_rows)}"
        assert compact_rows[0]["number"] == normal_boundary + 1, f"Compaction was request {compact_rows[0]['number']}, expected {normal_boundary + 1}"
        assert len(requests) == normal_boundary + 3, f"Expected {normal_boundary} replies + compact + two replies, found {len(requests)} requests"
        assert all(not row["compaction"] for row in requests[:normal_boundary]), f"One of the first {normal_boundary} replies compacted prematurely"
        assert not any(row["compaction"] for row in requests[-2:]), "The session did not resume normally after compaction"
        assert len({row["session_id"] for row in requests}) == 1, "Session identity changed"
        assert requests[0]["session_id"] == client.thread_id, "Unexpected session identity"
        assert requests[0]["window_id"] == requests[normal_boundary]["window_id"], "Compaction must use the original window"
        assert requests[-1]["window_id"] != requests[0]["window_id"], "Compaction did not advance the window"
        assert requests[-1]["input_items"] < requests[normal_boundary - 1]["input_items"], "History was not summarized"
        assert any(row["compacted"] for row in turns), "Codex emitted no native compaction completion event"
        assert all(row["marker_returned"] for row in turns[-2:]), "Continued responses did not retain the memory marker"
        assert requests[normal_boundary - 1]["assistant_items"] > normal_boundary - 1, "Fixture did not exercise multiple messages per response"
        assert requests[normal_boundary - 1]["counter_attempts"] == [normal_boundary], "Counter did not match the ordinary model request count"
        assert requests[normal_boundary]["counter_attempts"] == [normal_boundary], "Compaction request changed the counter"
        assert requests[-2]["counter_attempts"] == [1, normal_boundary], "First resumed request did not start a fresh window counter"
        assert requests[-1]["counter_attempts"] == [2, normal_boundary], "Second resumed request did not advance the fresh window counter"
        if scenario == "history-takeover":
            assert all(row["counter_attempts"] == [] for row in requests[:THRESHOLD - 1]), "Old-history requests were counted before installation"
        if scenario == "model-items":
            boundary_request = requests[normal_boundary - 1]
            assert boundary_request["assistant_items"] + boundary_request["response_output_items"] == MODEL_ITEM_LIMIT, "The model-item signal missed its intended boundary"
            assert normal_boundary < THRESHOLD, "Model-item protection did not run before the round limit"
        report["verified"] = True
        report["checks"] = {f"boundary_{normal_boundary - 1}_{normal_boundary}": True, "native_compaction_request": normal_boundary + 1,
                            "continued_requests": [normal_boundary + 2, normal_boundary + 3], "same_thread": True, "window_advanced": True,
                            "history_reduced": True, "marker_retained": True,
                            "multiple_assistant_items": True, "cumulative_tokens_exceed_window": normal_boundary * 10005 > 121600,
                            "counter_marker_stripped": True, "no_immediate_recompact": True,
                            "new_window_counter_1_then_2": True,
                            "history_takeover": scenario == "history-takeover", "model_item_guard": scenario == "model-items"}
    finally:
        if client is not None:
            # The helper owns a separate TemporaryDirectory. Validate it before
            # its close() performs recursive cleanup on Windows.
            ensure_within(client.root, parent)
            assert client.root.name.startswith("codex-appserver-probe-")
            client.close()
        stop_gateway(gateway)
        if server is not None:
            server.shutdown()
            server.server_close()
        report["gateway_tail"] = list(gateway_tail) if not report.get("verified") else []
        remove_isolated(directory, parent, "magpie-autocompact-e2e-")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plugin", type=Path, default=ROOT)
    parser.add_argument("--binary", type=Path,
                        default=os.environ.get("MAGPIE_TEST_BINARY") or shutil.which("magpie"),
                        help="Magpie executable (default: MAGPIE_TEST_BINARY, then magpie on PATH)")
    parser.add_argument("--scenario", choices=("fresh", "history-takeover", "model-items"), default="fresh")
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()
    if args.binary is None:
        parser.error("Magpie was not found on PATH. Set MAGPIE_TEST_BINARY or pass --binary with its executable path.")
    args.binary = args.binary.expanduser()
    if not args.binary.is_file():
        parser.error("The Magpie executable does not exist. Set MAGPIE_TEST_BINARY or pass --binary with an existing file.")
    report = {"verified": False, "mode": "offline-real-codex-and-magpie", "threshold": THRESHOLD, "plugin": str(args.plugin.resolve())}
    started = time.monotonic()
    try:
        run(args.plugin.resolve(strict=True), args.binary.resolve(strict=True), report, args.scenario)
    except Exception as exc:
        report["verified"] = False
        report["failure"] = f"{type(exc).__name__}: {exc}"
        traceback.print_exc()
    finally:
        if "plugin_sha256_start" in report:
            try:
                report["plugin_sha256_end"] = plugin_hashes(args.plugin.resolve(strict=True))
                report["plugin_files_unchanged"] = report["plugin_sha256_start"] == report["plugin_sha256_end"]
                if not report["plugin_files_unchanged"]:
                    report["verified"] = False
                    report["failure"] = "Plugin source files changed during the test; this report cannot validate deployment"
            except Exception as exc:
                report["verified"] = False
                report["plugin_files_unchanged"] = False
                report["failure"] = f"Could not recheck plugin source files: {type(exc).__name__}: {exc}"
    report["elapsed_seconds"] = round(time.monotonic() - started, 3)
    if args.output:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k not in ("requests", "turns", "gateway_tail")}, ensure_ascii=False), flush=True)
    return 0 if report["verified"] else 1


if __name__ == "__main__":
    sys.exit(main())
