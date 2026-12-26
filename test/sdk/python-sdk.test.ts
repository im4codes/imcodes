import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(import.meta.dirname, '..', '..');
const PY_SDK_DIR = join(REPO_ROOT, 'src', 'sdk', 'python');
const PY_SDK_FILE = join(PY_SDK_DIR, 'imcodes.py');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Python 3.10+ zero-dependency SDK (src/sdk/python/imcodes.py)', () => {
  it('compiles cleanly with python3 -m py_compile and passes full runtime tests against stub IMCODES_BIN', () => {
    const compileRes = spawnSync('python3', ['-m', 'py_compile', PY_SDK_FILE], {
      encoding: 'utf8',
    });
    expect(compileRes.status, compileRes.stderr).toBe(0);

    const dir = mkdtempSync(join(tmpdir(), 'imc-py-sdk-'));
    tempDirs.push(dir);
    const stubBin = join(dir, 'imcodes-stub');
    const logFile = join(dir, 'calls.jsonl');

    // Minimal stdlib-only mock CLI emulating every JSON shape of `imcodes ... --json`.
    writeFileSync(
      stubBin,
      `#!/usr/bin/env python3
import json, os, sys

argv = sys.argv[1:]
stdin_data = sys.stdin.read() if "--stdin" in argv else ""
with open(os.environ["STUB_LOG"], "a", encoding="utf-8") as fh:
    fh.write(json.dumps({"argv": argv, "stdin": stdin_data}) + "\\n")

cmd = argv[0] if argv else ""
if cmd == "machines":
    print(json.dumps({"ok": True, "machines": [
        {"name": "4668926325", "online": True, "execEnabled": True, "role": "controlled", "os": "macos", "controlMode": "remote_desktop", "kvmFeatures": []},
        {"name": "m-off", "online": False, "execEnabled": True, "role": "controlled"},
    ]}))
    sys.exit(0)

if cmd == "exec":
    if "--list-workloads" in argv:
        print(json.dumps({"ok": True, "workloads": [{"id": "wl-1", "state": "running", "commandPreview": "sleep 60", "shell": "bash", "pid": 123}], "liveScopeCount": 1, "maxLiveScopes": 8}))
        sys.exit(0)
    if "--stop" in argv or "--stop-all" in argv:
        print(json.dumps({"ok": True, "stopped": ["wl-1"], "notFound": []}))
        sys.exit(0)
    machine = argv[1]
    body = stdin_data if "--stdin" in argv else (argv[argv.index("--") + 1] if "--" in argv else "")
    if body == "COMPLETED_124":
        print(json.dumps({"outcome": "completed", "ok": False, "exitCode": 124, "stdout": "inner-timeout", "stderr": "", "timedOut": False}))
        sys.exit(124)
    if body == "COMPLETED_125":
        print(json.dumps({"outcome": "completed", "ok": False, "exitCode": 125, "stdout": "inner-125", "stderr": "", "timedOut": False}))
        sys.exit(125)
    if body == "TIMEOUT":
        print(json.dumps({"outcome": "node_timeout", "ok": False, "timedOut": True, "error": "timed out"}))
        sys.exit(124)
    if body == "INDETERMINATE":
        print(json.dumps({"outcome": "dispatched_no_result", "ok": False, "diagnostic": "lost socket"}))
        sys.exit(125)
    if body == "NONJSON_124":
        sys.stderr.write("plain timeout\\n")
        sys.exit(124)
    if body == "NONJSON_125":
        sys.stderr.write("plain indeterminate\\n")
        sys.exit(125)
    if body == "FAIL":
        print(json.dumps({"outcome": "completed", "ok": False, "exitCode": 3, "stdout": "", "stderr": "boom"}))
        sys.exit(3)
    if body == "NONJSON":
        sys.stderr.write("plain error text\\n")
        sys.exit(2)
    print(json.dumps({"outcome": "completed", "ok": True, "exitCode": 0, "stdout": f"{machine}:{body}", "stderr": "", "durationMs": 12}))
    sys.exit(0)

if cmd == "file":
    sub = argv[1]
    if sub == "send":
        print(json.dumps({"ok": True, "machine": "4668926325", "remotePath": "/remote/a.bin", "size": 7, "transport": "direct_p2p", "attachmentId": "att-s"}))
        sys.exit(0)
    if sub == "fetch":
        print(json.dumps({"ok": True, "machine": "4668926325", "destinationPath": "/local/b.bin", "size": 9, "transport": "relay", "attachmentId": "att-f"}))
        sys.exit(0)

if cmd == "port-forward":
    sub = argv[1]
    if sub == "open":
        print(json.dumps({"ok": True, "tunnel": {
            "tunnelId": "tun_py_1234567890",
            "listenNode": "self",
            "listenServerId": "srv_full",
            "listenHost": "127.0.0.1",
            "listenPort": 18088,
            "localEndpoint": "127.0.0.1:18088",
            "targetNode": argv[2],
            "targetServerId": "srv_ctl",
            "targetHost": "127.0.0.1",
            "targetPort": int(argv[3]),
            "transportMode": "direct_tcp",
            "activeConnections": 0,
            "bytesSent": 0,
            "bytesReceived": 0,
            "createdAt": 1700000000000,
            "expiresAt": 1700001800000,
            "label": "py-test",
        }}))
        sys.exit(0)
    if sub == "list":
        print(json.dumps({"ok": True, "tunnels": []}))
        sys.exit(0)
    if sub == "close":
        if os.environ.get("STUB_CLOSE_FAIL") == "1":
            print(json.dumps({"ok": False, "reason": "target_unavailable", "error": "close boom"}))
            sys.exit(1)
        print(json.dumps({"ok": True, "closedCount": 1, "closedTunnelIds": ["tun_py_1234567890"]}))
        sys.exit(0)

if cmd == "rcu":
    if argv[1] == "docs":
        print(json.dumps({"ok": True, "topic": argv[2], "text": "RCU guide text"}))
        sys.exit(0)
    args_raw = argv[argv.index("--args") + 1] if "--args" in argv else "{}"
    args_obj = json.loads(args_raw)
    shell_cmd = args_obj.get("command", "")
    if shell_cmd == "EXIT_124":
        inner = {"exitCode": 124, "stdout": "inner-124", "stderr": "", "timedOut": False}
        print(json.dumps({"ok": True, "outcome": "completed", "result": {"content": [{"type": "text", "text": json.dumps(inner)}]}}))
        sys.exit(124)
    if shell_cmd == "NONZERO":
        inner = {"exitCode": 2, "stdout": "", "stderr": "boom", "timedOut": False}
        print(json.dumps({"ok": True, "outcome": "completed", "result": {"content": [{"type": "text", "text": json.dumps(inner)}]}}))
        sys.exit(2)
    if shell_cmd == "TIMED_OUT":
        inner = {"exitCode": None, "stdout": "partial", "stderr": "", "timedOut": True, "error": "shell timeout"}
        print(json.dumps({"ok": True, "outcome": "completed", "result": {"content": [{"type": "text", "text": json.dumps(inner)}]}}))
        sys.exit(124)
    inner = {"exitCode": 0, "stdout": "gui-ok", "stderr": "", "timedOut": False}
    print(json.dumps({"ok": True, "outcome": "completed", "result": {"content": [{"type": "text", "text": json.dumps(inner)}]}}))
    sys.exit(0)

if cmd == "cloud-docs":
    print(json.dumps({"docs": [{"id": "cdoc_1"}]}))
    sys.exit(0)

if cmd == "send":
    if "--command" in argv and ("--reply" in argv or "--files" in argv):
        sys.stderr.write("Error: command cannot be combined with reply/files\\n")
        sys.exit(1)
    if "--" not in argv:
        sys.stderr.write("Error: missing -- boundary before send positionals\\n")
        sys.exit(1)
    print("Sent to deck_proj_brain.\\ndispatchId: dsp_py_1\\nmessageId: msg_py_1")
    sys.exit(0)

sys.stderr.write(f"unexpected cmd: {argv}\\n")
sys.exit(1)
`,
    );
    chmodSync(stubBin, 0o755);

    const testScript = `
import dataclasses, json, os
from typing import get_type_hints
from imcodes import (
    Imcodes,
    ImcodesCommandError,
    ImcodesIndeterminateError,
    ImcodesTimeoutError,
    ExecResult,
    MachineInfo,
    PortForwardTunnel,
)

assert dataclasses.is_dataclass(MachineInfo) and MachineInfo.__dataclass_params__.frozen
assert hasattr(ExecResult, "__slots__")
assert hasattr(PortForwardTunnel, "__slots__")

im = Imcodes(bin_path=os.environ["STUB_BIN"], home="/scoped/py-home")

ms = im.machines(include_offline=True)
assert len(ms) == 2 and ms[0].name == "4668926325" and ms[0].control_mode == "remote_desktop"

r = im.exec("4668926325", "-la", shell="bash", timeout_ms=5000)
assert r.ok and r.stdout == "4668926325:-la"

r_in = im.exec("4668926325", "echo from-stdin", use_stdin=True)
assert r_in.ok and r_in.stdout == "4668926325:echo from-stdin"

r_nonjson = im.exec("4668926325", "NONJSON")
assert not r_nonjson.ok and r_nonjson.exit_code == 2 and "plain error text" in r_nonjson.stderr

# Completed remote exit codes 124/125 MUST NOT be misclassified as timeout/indeterminate
for body, code in [("COMPLETED_124", 124), ("COMPLETED_125", 125)]:
    rc = im.exec("4668926325", body)
    assert rc.outcome == "completed" and not rc.ok and rc.exit_code == code and not rc.timed_out
    try:
        im.exec("4668926325", body, check=True)
        raise AssertionError(f"expected ImcodesCommandError for {body}")
    except ImcodesCommandError as exc:
        assert exc.exit_code == code
    m_res = im.exec_many(["m1"], body)
    assert m_res["m1"].outcome == "completed" and m_res["m1"].exit_code == code and not m_res["m1"].timed_out

for body, exc_cls in [
    ("TIMEOUT", ImcodesTimeoutError),
    ("INDETERMINATE", ImcodesIndeterminateError),
    ("NONJSON_124", ImcodesTimeoutError),
    ("NONJSON_125", ImcodesIndeterminateError),
]:
    try:
        im.exec("4668926325", body)
        raise AssertionError(f"expected {exc_cls} for {body}")
    except exc_cls:
        pass

try:
    im.exec("4668926325", "FAIL", check=True)
    raise AssertionError("expected ImcodesCommandError")
except ImcodesCommandError as exc:
    assert exc.exit_code == 3

many = im.exec_many(["m1", "m2", "m3"], "TIMEOUT", max_workers=2)
assert len(many) == 3 and all(v.outcome == "node_timeout" and v.timed_out for v in many.values())

wl = im.exec_list("4668926325")
assert len(wl.workloads) == 1 and wl.workloads[0].id == "wl-1" and wl.max_live_scopes == 8
st = im.exec_stop("4668926325", workload="wl-1")
assert st.stopped == ("wl-1",)

fs = im.file_send("4668926325", "/local/a.bin")
assert fs.remote_path == "/remote/a.bin" and fs.size == 7
ff = im.file_fetch("4668926325", "/remote/b.bin", "/local/b.bin", overwrite=True)
assert ff.destination_path == "/local/b.bin" and ff.transport == "relay"

with im.port_forward("4668926325", 8080, listen_port=18088, label="py-test") as tunnel:
    assert tunnel.tunnel_id == "tun_py_1234567890" and tunnel.listen_port == 18088

# Body exception MUST NOT be masked even when close fails
os.environ["STUB_CLOSE_FAIL"] = "1"
try:
    with Imcodes(bin_path=os.environ["STUB_BIN"], env={**os.environ, "STUB_CLOSE_FAIL": "1"}).port_forward("4668926325", 8080):
        raise RuntimeError("body boom")
except RuntimeError as exc:
    assert str(exc) == "body boom"
else:
    raise AssertionError("expected RuntimeError")
os.environ.pop("STUB_CLOSE_FAIL", None)

assert im.port_forward_list() == []
rcu_res = im.rcu_shell_session1("4668926325", "whoami", timeout_ms=5000, check=True)
assert rcu_res.ok and rcu_res.exit_code == 0 and not rcu_res.timed_out

# Real content[0].text non-zero exit (2) must report ok=False and raise ImcodesCommandError on check=True
rcu_nz = im.rcu_shell_session1("4668926325", "NONZERO", timeout_ms=5000)
assert not rcu_nz.ok and rcu_nz.outcome == "completed" and rcu_nz.exit_code == 2 and not rcu_nz.timed_out
try:
    im.rcu_shell_session1("4668926325", "NONZERO", timeout_ms=5000, check=True)
    raise AssertionError("expected ImcodesCommandError for NONZERO")
except ImcodesCommandError as exc:
    assert exc.exit_code == 2

# Real content[0].text completed exit 124 (timedOut=False) must NOT be misclassified as timeout
rcu_124 = im.rcu_shell_session1("4668926325", "EXIT_124", timeout_ms=5000)
assert not rcu_124.ok and rcu_124.outcome == "completed" and rcu_124.exit_code == 124 and not rcu_124.timed_out
try:
    im.rcu_shell_session1("4668926325", "EXIT_124", timeout_ms=5000, check=True)
    raise AssertionError("expected ImcodesCommandError for EXIT_124")
except ImcodesCommandError as exc:
    assert exc.exit_code == 124

# Real content[0].text timedOut=True MUST report timed_out=True and raise ImcodesTimeoutError on check=True
rcu_to = im.rcu_shell_session1("4668926325", "TIMED_OUT", timeout_ms=5000)
assert not rcu_to.ok and rcu_to.timed_out
try:
    im.rcu_shell_session1("4668926325", "TIMED_OUT", timeout_ms=5000, check=True)
    raise AssertionError("expected ImcodesTimeoutError for TIMED_OUT")
except ImcodesTimeoutError as exc:
    assert exc.exit_code == 124
assert im.rcu_docs("overview") == "RCU guide text"
cd_res = im.cloud_docs("list", "--json")
assert cd_res.exit_code == 0 and cd_res.data == {"docs": [{"id": "cdoc_1"}]}

# Separate ordinary reply+files send AND command-mode send (with leading-dash message + -- boundary)
s_reply = im.send("deck_proj_brain", "--check-this", files=["/tmp/a"], reply=True, force=True)
assert s_reply.ok and s_reply.dispatch_id == "dsp_py_1" and s_reply.message_id == "msg_py_1"
s_cmd = im.send("deck_proj_brain", "  /stop  ", force=True, command=True)
assert s_cmd.ok and s_cmd.dispatch_id == "dsp_py_1"

# Invalid command-mode combinations MUST fail locally before spawning CLI
for bad_kwargs in [
    {"command": True, "reply": True},
    {"command": True, "files": ["/tmp/a"]},
    {"command": True},
]:
    msg_arg = "   " if bad_kwargs == {"command": True} else "/stop"
    try:
        im.send("deck_proj_brain", msg_arg, **bad_kwargs)
        raise AssertionError(f"expected ValueError for {bad_kwargs}")
    except ValueError:
        pass

# Verify double-dash boundary was passed before dashed command -la and before send positionals
with open(os.environ["STUB_LOG"], encoding="utf-8") as fh:
    calls = [json.loads(line) for line in fh]
exec_dash = next(c for c in calls if c["argv"][:2] == ["exec", "4668926325"] and "-la" in c["argv"])
assert exec_dash["argv"].index("--") < exec_dash["argv"].index("-la")
assert "--home" in exec_dash["argv"] and "/scoped/py-home" in exec_dash["argv"]

send_calls = [c for c in calls if c["argv"][0] == "send"]
assert len(send_calls) == 2
assert send_calls[0]["argv"].index("--") < send_calls[0]["argv"].index("deck_proj_brain") < send_calls[0]["argv"].index("--check-this")
assert send_calls[1]["argv"] == ["send", "--force", "--command", "--", "deck_proj_brain", "/stop"]

# Verify port_forward context manager actually issued close both times
closes = [c for c in calls if c["argv"][:2] == ["port-forward", "close"]]
assert len(closes) == 2

print("PYTHON_SDK_ALL_OK")
`;

    const runRes = spawnSync('python3', ['-c', testScript], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PYTHONPATH: PY_SDK_DIR,
        STUB_BIN: stubBin,
        STUB_LOG: logFile,
      },
    });
    expect(runRes.status, `${runRes.stdout}\n${runRes.stderr}`).toBe(0);
    expect(runRes.stdout).toContain('PYTHON_SDK_ALL_OK');
  });
});
