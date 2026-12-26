"""Zero-dependency, strongly-typed Python 3.10+ SDK for IM.codes remote automation.

Thin stdlib-only wrapper around the ``imcodes ... --json`` CLI commands with no
third-party packages and no re-implemented HTTP, WebSocket, P2P, or auth logic.
"""
from __future__ import annotations

from collections.abc import Iterator, Mapping, Sequence
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass
import json
import os
import re
import shutil
import subprocess
from typing import Any, Literal

__all__ = [
    "CloudDocsResult",
    "ControlMode",
    "ExecListResult",
    "ExecOutcome",
    "ExecResult",
    "ExecStopResult",
    "ExecWorkload",
    "FileFetchResult",
    "FileSendResult",
    "Imcodes",
    "ImcodesCommandError",
    "ImcodesError",
    "ImcodesIndeterminateError",
    "ImcodesTimeoutError",
    "MachineInfo",
    "PortForwardCloseResult",
    "PortForwardTunnel",
    "RcuDocTopic",
    "RcuResult",
    "SendResult",
    "ShellType",
    "TransportMode",
    "TransportPref",
    "cloud_docs",
    "exec_command",
    "exec_many",
    "file_fetch",
    "file_send",
    "machines",
    "port_forward",
    "rcu",
    "rcu_docs",
    "rcu_shell_session1",
    "send",
]

ShellType = Literal["sh", "bash", "powershell", "cmd"]
TransportPref = Literal["auto", "p2p_only", "relay"]
TransportMode = Literal["direct_tcp", "direct_udp_p2p", "relay"]
ExecOutcome = Literal[
    "completed",
    "node_timeout",
    "spawn_error",
    "not_dispatched",
    "dispatched_no_result",
]
ControlMode = Literal["aikvm", "remote_desktop", "headless"]
RcuDocTopic = Literal[
    "overview",
    "workflow",
    "tools",
    "browser",
    "windows",
    "kvm",
    "safety",
]

_DISPATCH_ID_RE = re.compile(r"^dispatchId:\s*(\S+)\s*$", re.MULTILINE)
_MESSAGE_ID_RE = re.compile(r"^messageId:\s*(\S+)\s*$", re.MULTILINE)


class ImcodesError(Exception):
    """Base error raised by the IM.codes Python SDK."""

    def __init__(
        self,
        message: str,
        *,
        reason: str | None = None,
        exit_code: int | None = None,
        stderr: str = "",
        payload: dict[str, Any] | None = None,
    ) -> None:
        super().__init__(message)
        self.reason = reason
        self.exit_code = exit_code
        self.stderr = stderr
        self.payload = payload


class ImcodesTimeoutError(ImcodesError):
    """Raised when a remote command or RCU call times out on the target node."""


class ImcodesIndeterminateError(ImcodesError):
    """Raised when a request was dispatched but no definitive result returned."""


class ImcodesCommandError(ImcodesError):
    """Raised when a remote command fails and ``check=True`` was requested."""


@dataclass(frozen=True, slots=True)
class MachineInfo:
    name: str
    online: bool
    exec_enabled: bool
    role: str = "controlled"
    display_name: str | None = None
    os: str | None = None
    control_mode: ControlMode | None = None
    kvm_features: tuple[str, ...] = ()
    team_ids: tuple[str, ...] = ()
    team_names: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class ExecResult:
    outcome: ExecOutcome
    ok: bool
    exit_code: int | None
    stdout: str
    stderr: str
    timed_out: bool = False
    truncated: bool = False
    duration_ms: int | None = None
    diagnostic: str | None = None
    error: str | None = None
    reason: str | None = None
    raw: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class ExecWorkload:
    id: str
    state: str
    command_preview: str = ""
    shell: str | None = None
    pid: int | None = None
    started_at: int | None = None
    raw: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class ExecListResult:
    workloads: tuple[ExecWorkload, ...]
    live_scope_count: int | None = None
    max_live_scopes: int | None = None
    slice_memory_bytes: int | None = None
    host_total_ram_bytes: int | None = None
    host_available_ram_bytes: int | None = None


@dataclass(frozen=True, slots=True)
class ExecStopResult:
    stopped: tuple[str, ...]
    not_found: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class FileSendResult:
    machine: str
    remote_path: str
    size: int
    transport: str
    attachment_id: str


@dataclass(frozen=True, slots=True)
class FileFetchResult:
    machine: str
    destination_path: str
    size: int
    transport: str
    attachment_id: str


@dataclass(frozen=True, slots=True)
class PortForwardTunnel:
    tunnel_id: str
    listen_node: str
    listen_server_id: str
    listen_host: str
    listen_port: int
    local_endpoint: str
    target_node: str
    target_server_id: str
    target_host: str
    target_port: int
    transport_mode: TransportMode
    active_connections: int = 0
    bytes_sent: int = 0
    bytes_received: int = 0
    created_at: int = 0
    expires_at: int = 0
    listen_node_id: str | None = None
    target_node_id: str | None = None
    label: str | None = None


@dataclass(frozen=True, slots=True)
class PortForwardCloseResult:
    closed_count: int
    closed_tunnel_ids: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class RcuResult:
    ok: bool
    outcome: str
    result: dict[str, Any] | None = None
    error: str | None = None
    reason: str | None = None
    diagnostic: str | None = None
    timed_out: bool = False
    exit_code: int | None = None
    raw: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class CloudDocsResult:
    exit_code: int
    stdout: str
    stderr: str
    data: Any = None


@dataclass(frozen=True, slots=True)
class SendResult:
    ok: bool
    target: str
    stdout: str
    stderr: str
    dispatch_id: str | None = None
    message_id: str | None = None


def _parse_json_object(raw: str) -> dict[str, Any] | None:
    text = raw.strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
    except json.JSONDecodeError:
        return None
    return parsed if isinstance(parsed, dict) else None


def _parse_json_any(raw: str) -> Any:
    text = raw.strip()
    if not text:
        return None
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


def _opt_str(data: Mapping[str, Any], key: str) -> str | None:
    val = data.get(key)
    return val if isinstance(val, str) else None


def _opt_int(data: Mapping[str, Any], key: str) -> int | None:
    val = data.get(key)
    return val if isinstance(val, int) and not isinstance(val, bool) else None


def _str_tuple(data: Mapping[str, Any], key: str) -> tuple[str, ...]:
    val = data.get(key)
    if not isinstance(val, list):
        return ()
    return tuple(item for item in val if isinstance(item, str))


def _extract_shell_session1_payload(result_dict: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not result_dict:
        return None
    content = result_dict.get("content")
    if not isinstance(content, list):
        return None
    for item in content:
        if isinstance(item, dict) and item.get("type") == "text" and isinstance(item.get("text"), str):
            return _parse_json_object(item["text"])
    return None


def _parse_tunnel(raw: Mapping[str, Any]) -> PortForwardTunnel:
    transport_raw = str(raw.get("transportMode", "relay"))
    transport: TransportMode = (
        transport_raw  # type: ignore[assignment]
        if transport_raw in ("direct_tcp", "direct_udp_p2p", "relay")
        else "relay"
    )
    return PortForwardTunnel(
        tunnel_id=str(raw.get("tunnelId", "")),
        listen_node=str(raw.get("listenNode", "")),
        listen_server_id=str(raw.get("listenServerId", "")),
        listen_host=str(raw.get("listenHost", "127.0.0.1")),
        listen_port=int(raw.get("listenPort", 0)),
        local_endpoint=str(raw.get("localEndpoint", "")),
        target_node=str(raw.get("targetNode", "")),
        target_server_id=str(raw.get("targetServerId", "")),
        target_host=str(raw.get("targetHost", "127.0.0.1")),
        target_port=int(raw.get("targetPort", 0)),
        transport_mode=transport,
        active_connections=_opt_int(raw, "activeConnections") or 0,
        bytes_sent=_opt_int(raw, "bytesSent") or 0,
        bytes_received=_opt_int(raw, "bytesReceived") or 0,
        created_at=_opt_int(raw, "createdAt") or 0,
        expires_at=_opt_int(raw, "expiresAt") or 0,
        listen_node_id=_opt_str(raw, "listenNodeId"),
        target_node_id=_opt_str(raw, "targetNodeId"),
        label=_opt_str(raw, "label"),
    )


def _error_from_payload(
    fallback: str,
    exit_code: int,
    stderr: str,
    payload: dict[str, Any] | None,
) -> ImcodesError:
    reason = _opt_str(payload, "reason") if payload else None
    msg = (
        (_opt_str(payload, "error") or _opt_str(payload, "message"))
        if payload
        else None
    ) or stderr.strip() or fallback
    explicit_outcome = _opt_str(payload, "outcome") if payload else None
    if explicit_outcome in (
        "completed",
        "node_timeout",
        "spawn_error",
        "not_dispatched",
        "dispatched_no_result",
    ):
        if explicit_outcome == "node_timeout":
            return ImcodesTimeoutError(
                msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
            )
        if explicit_outcome == "dispatched_no_result":
            return ImcodesIndeterminateError(
                msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
            )
        return ImcodesError(
            msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
        )
    if exit_code == 124:
        return ImcodesTimeoutError(
            msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
        )
    if exit_code == 125:
        return ImcodesIndeterminateError(
            msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
        )
    return ImcodesError(
        msg, reason=reason, exit_code=exit_code, stderr=stderr, payload=payload
    )


class Imcodes:
    """Strongly-typed Python 3.10+ wrapper around the ``imcodes`` CLI."""

    def __init__(
        self,
        *,
        bin_path: str | None = None,
        home: str | None = None,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self._bin_path = bin_path
        self._home = home
        self._env = dict(os.environ if env is None else env)

    def _resolve_bin(self) -> str:
        if self._bin_path:
            return self._bin_path
        env_bin = self._env.get("IMCODES_BIN", "").strip()
        if env_bin:
            return env_bin
        found = shutil.which("imcodes", path=self._env.get("PATH"))
        if found:
            return found
        raise ImcodesError(
            "imcodes CLI binary not found; set bin_path or IMCODES_BIN",
            reason="feature_disabled",
        )

    def _run(
        self,
        args: Sequence[str],
        *,
        stdin_text: str | None = None,
        include_home: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        cmd = [self._resolve_bin(), *args]
        if include_home and self._home:
            cmd.extend(["--home", self._home])
        return subprocess.run(
            cmd,
            input=stdin_text,
            text=True,
            encoding="utf-8",
            errors="replace",
            capture_output=True,
            env=self._env,
            check=False,
        )

    def machines(self, *, include_offline: bool = False) -> list[MachineInfo]:
        args: list[str] = ["machines", "--json"]
        if include_offline:
            args.append("--offline")
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes machines failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        items = payload.get("machines")
        if not isinstance(items, list):
            raise ImcodesError(
                "imcodes machines returned malformed payload",
                exit_code=proc.returncode,
                stderr=proc.stderr,
                payload=payload,
            )
        out: list[MachineInfo] = []
        for entry in items:
            if not isinstance(entry, dict):
                continue
            mode_raw = _opt_str(entry, "controlMode")
            mode: ControlMode | None = (
                mode_raw  # type: ignore[assignment]
                if mode_raw in ("aikvm", "remote_desktop", "headless")
                else None
            )
            out.append(
                MachineInfo(
                    name=str(entry.get("name", "")),
                    online=bool(entry.get("online", False)),
                    exec_enabled=bool(entry.get("execEnabled", False)),
                    role=str(entry.get("role", "controlled")),
                    display_name=_opt_str(entry, "displayName"),
                    os=_opt_str(entry, "os"),
                    control_mode=mode,
                    kvm_features=_str_tuple(entry, "kvmFeatures"),
                    team_ids=_str_tuple(entry, "teamIds"),
                    team_names=_str_tuple(entry, "teamNames"),
                )
            )
        return out

    def exec(
        self,
        machine: str,
        command: str,
        *,
        shell: ShellType | None = None,
        timeout_ms: int | None = None,
        use_stdin: bool = False,
        check: bool = False,
    ) -> ExecResult:
        args: list[str] = ["exec", machine, "--json"]
        if shell is not None:
            args.extend(["--shell", shell])
        if timeout_ms is not None:
            args.extend(["--timeout", str(timeout_ms)])
        if self._home:
            args.extend(["--home", self._home])
        if use_stdin:
            args.append("--stdin")
            proc = self._run(args, stdin_text=command, include_home=False)
        else:
            args.extend(["--", command])
            proc = self._run(args, include_home=False)

        payload = _parse_json_object(proc.stdout)
        if payload is None:
            if proc.returncode == 124:
                raise ImcodesTimeoutError(
                    proc.stderr.strip() or f"exec timed out on {machine}",
                    exit_code=124,
                    stderr=proc.stderr,
                )
            if proc.returncode == 125:
                raise ImcodesIndeterminateError(
                    proc.stderr.strip() or f"exec outcome indeterminate on {machine}",
                    exit_code=125,
                    stderr=proc.stderr,
                )
            result = ExecResult(
                outcome="completed" if proc.returncode == 0 else "not_dispatched",
                ok=proc.returncode == 0,
                exit_code=proc.returncode,
                stdout=proc.stdout,
                stderr=proc.stderr,
                error=None if proc.returncode == 0 else (proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"),
            )
            if check and not result.ok:
                raise ImcodesCommandError(
                    result.error or f"exec failed on {machine} (exit {proc.returncode})",
                    exit_code=proc.returncode,
                    stderr=proc.stderr,
                )
            return result

        outcome_raw = _opt_str(payload, "outcome")
        has_explicit_outcome = outcome_raw in (
            "completed",
            "node_timeout",
            "spawn_error",
            "not_dispatched",
            "dispatched_no_result",
        )
        if has_explicit_outcome:
            outcome: ExecOutcome = outcome_raw  # type: ignore[assignment]
        else:
            outcome = "completed" if proc.returncode == 0 and payload.get("ok") is True else "not_dispatched"

        # Prefer valid JSON outcome over process returncode so a completed remote
        # command exiting 124 or 125 is never misclassified as timeout/indeterminate.
        is_node_timeout = outcome == "node_timeout" or (
            not has_explicit_outcome and proc.returncode == 124
        )
        is_indeterminate = outcome == "dispatched_no_result" or (
            not has_explicit_outcome and proc.returncode == 125
        )
        timed_out = bool(payload.get("timedOut") is True or is_node_timeout)
        raw_exit = _opt_int(payload, "exitCode")
        exit_code = raw_exit if raw_exit is not None else (0 if payload.get("ok") is True and outcome == "completed" else proc.returncode)
        ok = bool(outcome == "completed" and payload.get("ok") is not False and exit_code == 0 and proc.returncode == 0)

        result = ExecResult(
            outcome=outcome,
            ok=ok,
            exit_code=exit_code,
            stdout=str(payload.get("stdout", "") or ""),
            stderr=str(payload.get("stderr", "") or ""),
            timed_out=timed_out,
            truncated=bool(payload.get("truncated", False)),
            duration_ms=_opt_int(payload, "durationMs"),
            diagnostic=_opt_str(payload, "diagnostic"),
            error=_opt_str(payload, "error"),
            reason=_opt_str(payload, "reason"),
            raw=payload,
        )

        if is_node_timeout:
            raise ImcodesTimeoutError(
                result.error or result.diagnostic or f"exec timed out on {machine}",
                reason=result.reason,
                exit_code=124,
                stderr=result.stderr or proc.stderr,
                payload=payload,
            )
        if is_indeterminate:
            raise ImcodesIndeterminateError(
                result.error or result.diagnostic or f"exec outcome indeterminate on {machine}",
                reason=result.reason,
                exit_code=125,
                stderr=result.stderr or proc.stderr,
                payload=payload,
            )
        if check and not result.ok:
            raise ImcodesCommandError(
                result.error or result.diagnostic or f"exec failed on {machine} (exit {result.exit_code})",
                reason=result.reason,
                exit_code=result.exit_code,
                stderr=result.stderr or proc.stderr,
                payload=payload,
            )
        return result

    def exec_many(
        self,
        machines: Sequence[str],
        command: str,
        *,
        shell: ShellType | None = None,
        timeout_ms: int | None = None,
        use_stdin: bool = False,
        max_workers: int = 8,
    ) -> dict[str, ExecResult]:
        if max_workers < 1:
            raise ValueError("max_workers must be >= 1")
        if not machines:
            return {}

        def _run_one(machine: str) -> tuple[str, ExecResult]:
            try:
                return machine, self.exec(
                    machine,
                    command,
                    shell=shell,
                    timeout_ms=timeout_ms,
                    use_stdin=use_stdin,
                )
            except ImcodesTimeoutError as exc:
                return machine, ExecResult(
                    outcome="node_timeout",
                    ok=False,
                    exit_code=124,
                    stdout="",
                    stderr=exc.stderr,
                    timed_out=True,
                    error=str(exc),
                    reason=exc.reason,
                    raw=exc.payload,
                )
            except ImcodesIndeterminateError as exc:
                return machine, ExecResult(
                    outcome="dispatched_no_result",
                    ok=False,
                    exit_code=125,
                    stdout="",
                    stderr=exc.stderr,
                    error=str(exc),
                    reason=exc.reason,
                    raw=exc.payload,
                )
            except ImcodesError as exc:
                return machine, ExecResult(
                    outcome="not_dispatched",
                    ok=False,
                    exit_code=exc.exit_code,
                    stdout="",
                    stderr=exc.stderr,
                    error=str(exc),
                    reason=exc.reason,
                    raw=exc.payload,
                )

        workers = min(max_workers, len(machines))
        with ThreadPoolExecutor(max_workers=workers) as pool:
            return dict(pool.map(_run_one, machines))

    def exec_list(self, machine: str) -> ExecListResult:
        proc = self._run(["exec", machine, "--list-workloads", "--json"])
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes exec --list-workloads failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        raw_workloads = payload.get("workloads")
        workloads: list[ExecWorkload] = []
        if isinstance(raw_workloads, list):
            for entry in raw_workloads:
                if not isinstance(entry, dict):
                    continue
                workloads.append(
                    ExecWorkload(
                        id=str(entry.get("id", "")),
                        state=str(entry.get("state", "")),
                        command_preview=str(entry.get("commandPreview", "")),
                        shell=_opt_str(entry, "shell"),
                        pid=_opt_int(entry, "pid"),
                        started_at=_opt_int(entry, "startedAt"),
                        raw=entry,
                    )
                )
        return ExecListResult(
            workloads=tuple(workloads),
            live_scope_count=_opt_int(payload, "liveScopeCount"),
            max_live_scopes=_opt_int(payload, "maxLiveScopes"),
            slice_memory_bytes=_opt_int(payload, "sliceMemoryBytes"),
            host_total_ram_bytes=_opt_int(payload, "hostTotalRamBytes"),
            host_available_ram_bytes=_opt_int(payload, "hostAvailableRamBytes"),
        )

    def exec_stop(
        self,
        machine: str,
        *,
        workload: str | None = None,
        all_workloads: bool = False,
    ) -> ExecStopResult:
        if workload is not None and all_workloads:
            raise ValueError("cannot combine workload and all_workloads=True")
        if workload is None and not all_workloads:
            raise ValueError("specify workload or all_workloads=True")
        args = ["exec", machine, "--json"]
        if all_workloads:
            args.append("--stop-all")
        else:
            assert workload is not None
            args.extend(["--stop", workload])
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes exec --stop failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        return ExecStopResult(
            stopped=_str_tuple(payload, "stopped"),
            not_found=_str_tuple(payload, "notFound"),
        )

    def file_send(self, machine: str, source_path: str) -> FileSendResult:
        args = ["file", "send", "--json"]
        if self._home:
            args.extend(["--home", self._home])
        args.extend(["--", machine, source_path])
        proc = self._run(args, include_home=False)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes file send failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        return FileSendResult(
            machine=str(payload.get("machine", machine)),
            remote_path=str(payload.get("remotePath", "")),
            size=int(payload.get("size", 0)),
            transport=str(payload.get("transport", "")),
            attachment_id=str(payload.get("attachmentId", "")),
        )

    def file_fetch(
        self,
        machine: str,
        remote_path: str,
        destination_path: str,
        *,
        overwrite: bool = False,
    ) -> FileFetchResult:
        args = ["file", "fetch", "--json"]
        if overwrite:
            args.append("--overwrite")
        if self._home:
            args.extend(["--home", self._home])
        args.extend(["--", machine, remote_path, destination_path])
        proc = self._run(args, include_home=False)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes file fetch failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        return FileFetchResult(
            machine=str(payload.get("machine", machine)),
            destination_path=str(payload.get("destinationPath", "")),
            size=int(payload.get("size", 0)),
            transport=str(payload.get("transport", "")),
            attachment_id=str(payload.get("attachmentId", "")),
        )

    def port_forward_open(
        self,
        target_node: str,
        target_port: int,
        *,
        listen_port: int | None = None,
        listen_node: str | None = None,
        target_host: str | None = None,
        ttl_seconds: int | None = None,
        transport: TransportPref | None = None,
        label: str | None = None,
    ) -> PortForwardTunnel:
        args = ["port-forward", "open", target_node, str(target_port), "--json"]
        if listen_port is not None:
            args.extend(["--listen-port", str(listen_port)])
        if listen_node is not None:
            args.extend(["--listen-node", listen_node])
        if target_host is not None:
            args.extend(["--target-host", target_host])
        if ttl_seconds is not None:
            args.extend(["--ttl", str(ttl_seconds)])
        if transport is not None:
            args.extend(["--transport", transport])
        if label is not None:
            args.append(f"--label={label}")
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes port-forward open failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        tunnel_raw = payload.get("tunnel")
        if not isinstance(tunnel_raw, dict):
            raise ImcodesError(
                "imcodes port-forward open returned malformed payload",
                exit_code=proc.returncode,
                stderr=proc.stderr,
                payload=payload,
            )
        return _parse_tunnel(tunnel_raw)

    def port_forward_list(self, *, node: str | None = None) -> list[PortForwardTunnel]:
        args = ["port-forward", "list", "--json"]
        if node is not None:
            args.extend(["--node", node])
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes port-forward list failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        tunnels_raw = payload.get("tunnels")
        if not isinstance(tunnels_raw, list):
            raise ImcodesError(
                "imcodes port-forward list returned malformed payload",
                exit_code=proc.returncode,
                stderr=proc.stderr,
                payload=payload,
            )
        return [_parse_tunnel(item) for item in tunnels_raw if isinstance(item, dict)]

    def port_forward_close(
        self,
        tunnel_id: str | None = None,
        *,
        all_tunnels: bool = False,
        node: str | None = None,
    ) -> PortForwardCloseResult:
        if tunnel_id is not None and all_tunnels:
            raise ValueError("cannot combine tunnel_id and all_tunnels=True")
        if tunnel_id is None and not all_tunnels:
            raise ValueError("specify tunnel_id or all_tunnels=True")
        if tunnel_id is not None and node is not None:
            raise ValueError("cannot combine tunnel_id and node")
        args = ["port-forward", "close", "--json"]
        if all_tunnels:
            args.append("--all")
            if node is not None:
                args.extend(["--node", node])
        else:
            assert tunnel_id is not None
            args.append(tunnel_id)
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes port-forward close failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        return PortForwardCloseResult(
            closed_count=int(payload.get("closedCount", 0)),
            closed_tunnel_ids=_str_tuple(payload, "closedTunnelIds"),
        )

    @contextmanager
    def port_forward(
        self,
        target_node: str,
        target_port: int,
        *,
        listen_port: int | None = None,
        listen_node: str | None = None,
        target_host: str | None = None,
        ttl_seconds: int | None = None,
        transport: TransportPref | None = None,
        label: str | None = None,
    ) -> Iterator[PortForwardTunnel]:
        tunnel = self.port_forward_open(
            target_node,
            target_port,
            listen_port=listen_port,
            listen_node=listen_node,
            target_host=target_host,
            ttl_seconds=ttl_seconds,
            transport=transport,
            label=label,
        )
        body_failed = False
        try:
            yield tunnel
        except BaseException:
            body_failed = True
            raise
        finally:
            try:
                self.port_forward_close(tunnel.tunnel_id)
            except BaseException:
                if not body_failed:
                    raise

    def rcu(
        self,
        machine: str,
        tool: str,
        *,
        arguments: Mapping[str, Any] | None = None,
        timeout_ms: int | None = None,
        check: bool = False,
    ) -> RcuResult:
        args = ["rcu", machine, tool, "--json"]
        if timeout_ms is not None:
            args.extend(["--timeout", str(timeout_ms)])
        if arguments is not None:
            args.extend(["--args", json.dumps(dict(arguments))])
        proc = self._run(args)
        payload = _parse_json_object(proc.stdout)
        if payload is None:
            if check:
                raise _error_from_payload(
                    f"imcodes rcu {tool} failed on {machine} with exit {proc.returncode}",
                    proc.returncode,
                    proc.stderr,
                    None,
                )
            return RcuResult(
                ok=proc.returncode == 0,
                outcome="completed" if proc.returncode == 0 else "not_dispatched",
                error=None if proc.returncode == 0 else (proc.stderr.strip() or proc.stdout.strip() or f"exit {proc.returncode}"),
                timed_out=proc.returncode == 124,
                exit_code=proc.returncode,
            )

        raw_result = payload.get("result")
        result_dict = raw_result if isinstance(raw_result, dict) else None
        shell_payload = _extract_shell_session1_payload(result_dict) if tool == "shell_session1" else None
        explicit_outcome = _opt_str(payload, "outcome")
        outcome = explicit_outcome if explicit_outcome else ("completed" if payload.get("ok") is True else "tool_error")
        has_explicit_outcome = explicit_outcome is not None
        is_indeterminate = outcome == "dispatched_no_result" or (
            not has_explicit_outcome and proc.returncode == 125
        )
        timed_out = bool(
            (shell_payload and shell_payload.get("timedOut") is True)
            or (result_dict and result_dict.get("timedOut") is True)
            or (not has_explicit_outcome and proc.returncode == 124)
        )
        shell_exit = _opt_int(shell_payload, "exitCode") if shell_payload is not None else None
        if shell_exit is not None:
            exit_code: int | None = shell_exit
        elif result_dict is not None:
            exit_code = _opt_int(result_dict, "exitCode")
        else:
            exit_code = proc.returncode
        shell_ok = not timed_out and (shell_exit is None or shell_exit == 0)
        ok = bool(payload.get("ok") is True and shell_ok)
        error_msg = _opt_str(payload, "error") or (_opt_str(shell_payload, "error") if shell_payload else None)
        rcu_res = RcuResult(
            ok=ok,
            outcome=outcome,
            result=result_dict,
            error=error_msg,
            reason=_opt_str(payload, "reason"),
            diagnostic=_opt_str(payload, "diagnostic"),
            timed_out=timed_out,
            exit_code=exit_code,
            raw=payload,
        )
        if check and not ok:
            if is_indeterminate:
                raise ImcodesIndeterminateError(
                    rcu_res.error or rcu_res.diagnostic or f"rcu outcome indeterminate on {machine}",
                    reason=rcu_res.reason,
                    exit_code=125,
                    stderr=proc.stderr,
                    payload=payload,
                )
            if timed_out:
                raise ImcodesTimeoutError(
                    rcu_res.error or rcu_res.diagnostic or f"rcu timed out on {machine}",
                    reason=rcu_res.reason,
                    exit_code=124,
                    stderr=proc.stderr,
                    payload=payload,
                )
            raise ImcodesCommandError(
                rcu_res.error or rcu_res.diagnostic or f"rcu {tool} failed on {machine}",
                reason=rcu_res.reason,
                exit_code=exit_code if exit_code is not None else proc.returncode,
                stderr=proc.stderr,
                payload=payload,
            )
        return rcu_res

    def rcu_shell_session1(
        self,
        machine: str,
        command: str,
        *,
        timeout_ms: int | None = None,
        check: bool = False,
    ) -> RcuResult:
        return self.rcu(
            machine,
            "shell_session1",
            arguments={"command": command},
            timeout_ms=timeout_ms,
            check=check,
        )

    def rcu_docs(self, topic: RcuDocTopic | str = "overview") -> str:
        proc = self._run(["rcu", "docs", topic, "--json"], include_home=False)
        payload = _parse_json_object(proc.stdout)
        if proc.returncode != 0 or not payload or payload.get("ok") is not True:
            raise _error_from_payload(
                f"imcodes rcu docs {topic} failed with exit {proc.returncode}",
                proc.returncode,
                proc.stderr,
                payload,
            )
        return str(payload.get("text", ""))

    def cloud_docs(self, *args: str) -> CloudDocsResult:
        cmd_args = ["cloud-docs", *args]
        proc = self._run(cmd_args)
        data = _parse_json_any(proc.stdout)
        if data is None and proc.returncode != 0:
            data = _parse_json_any(proc.stderr)
        return CloudDocsResult(
            exit_code=proc.returncode,
            stdout=proc.stdout,
            stderr=proc.stderr,
            data=data,
        )

    def send(
        self,
        target: str,
        message: str,
        *,
        files: Sequence[str] | None = None,
        reply: bool = False,
        force: bool = False,
        command: bool = False,
    ) -> SendResult:
        if not target.strip():
            raise ValueError("target must not be empty")
        if command:
            if not message.strip():
                raise ValueError("command requires a non-empty message")
            if reply:
                raise ValueError("command cannot be combined with reply")
            if files:
                raise ValueError("command cannot be combined with files")
        elif not message:
            raise ValueError("message must not be empty")
        args: list[str] = ["send"]
        if files:
            args.extend(["--files", ",".join(files)])
        if reply:
            args.append("--reply")
        if force:
            args.append("--force")
        if command:
            args.append("--command")
        args.extend(["--", target, message.strip() if command else message])
        proc = self._run(args, include_home=False)
        dispatch_match = _DISPATCH_ID_RE.search(proc.stdout)
        message_match = _MESSAGE_ID_RE.search(proc.stdout)
        return SendResult(
            ok=proc.returncode == 0,
            target=target,
            stdout=proc.stdout,
            stderr=proc.stderr,
            dispatch_id=dispatch_match.group(1) if dispatch_match else None,
            message_id=message_match.group(1) if message_match else None,
        )


_default_client = Imcodes()


def machines(*, include_offline: bool = False) -> list[MachineInfo]:
    return _default_client.machines(include_offline=include_offline)


def exec_command(
    machine: str,
    command: str,
    *,
    shell: ShellType | None = None,
    timeout_ms: int | None = None,
    use_stdin: bool = False,
    check: bool = False,
) -> ExecResult:
    return _default_client.exec(
        machine,
        command,
        shell=shell,
        timeout_ms=timeout_ms,
        use_stdin=use_stdin,
        check=check,
    )


def exec_many(
    machines_list: Sequence[str],
    command: str,
    *,
    shell: ShellType | None = None,
    timeout_ms: int | None = None,
    use_stdin: bool = False,
    max_workers: int = 8,
) -> dict[str, ExecResult]:
    return _default_client.exec_many(
        machines_list,
        command,
        shell=shell,
        timeout_ms=timeout_ms,
        use_stdin=use_stdin,
        max_workers=max_workers,
    )


def file_send(machine: str, source_path: str) -> FileSendResult:
    return _default_client.file_send(machine, source_path)


def file_fetch(
    machine: str,
    remote_path: str,
    destination_path: str,
    *,
    overwrite: bool = False,
) -> FileFetchResult:
    return _default_client.file_fetch(
        machine, remote_path, destination_path, overwrite=overwrite
    )


@contextmanager
def port_forward(
    target_node: str,
    target_port: int,
    *,
    listen_port: int | None = None,
    listen_node: str | None = None,
    target_host: str | None = None,
    ttl_seconds: int | None = None,
    transport: TransportPref | None = None,
    label: str | None = None,
) -> Iterator[PortForwardTunnel]:
    with _default_client.port_forward(
        target_node,
        target_port,
        listen_port=listen_port,
        listen_node=listen_node,
        target_host=target_host,
        ttl_seconds=ttl_seconds,
        transport=transport,
        label=label,
    ) as tunnel:
        yield tunnel


def rcu(
    machine: str,
    tool: str,
    *,
    arguments: Mapping[str, Any] | None = None,
    timeout_ms: int | None = None,
    check: bool = False,
) -> RcuResult:
    return _default_client.rcu(
        machine, tool, arguments=arguments, timeout_ms=timeout_ms, check=check
    )


def rcu_shell_session1(
    machine: str,
    command: str,
    *,
    timeout_ms: int | None = None,
    check: bool = False,
) -> RcuResult:
    return _default_client.rcu_shell_session1(
        machine, command, timeout_ms=timeout_ms, check=check
    )


def rcu_docs(topic: RcuDocTopic | str = "overview") -> str:
    return _default_client.rcu_docs(topic)


def cloud_docs(*args: str) -> CloudDocsResult:
    return _default_client.cloud_docs(*args)


def send(
    target: str,
    message: str,
    *,
    files: Sequence[str] | None = None,
    reply: bool = False,
    force: bool = False,
    command: bool = False,
) -> SendResult:
    return _default_client.send(
        target, message, files=files, reply=reply, force=force, command=command
    )
