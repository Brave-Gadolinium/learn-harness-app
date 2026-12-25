#!/usr/bin/env python3
"""SPIKE-001: запуск команды в WSL2 через bubblewrap и systemd cgroup.

Запускается только доверенным worker'ом как root внутри выделенного WSL2
дистрибутива. Не является API для модели или браузера. Команда выполняется:
  * в отдельном PID/NET/IPC/UTS/user namespace bubblewrap;
  * с пустым окружением, uid/gid nobody, только read-only /usr и rw /workspace;
  * без /mnt, /home, /run хоста, без сети и без Windows interop;
  * в transient systemd service с MemoryMax, CPUQuota, TasksMax, RuntimeMaxSec.

Протокол: python3 wsl-sandbox-runner.py <request.json> <result.json>
          python3 wsl-sandbox-runner.py --cancel <runId>
"""
from __future__ import annotations

import json
import os
import re
import shutil
import stat
import subprocess
import sys
import threading
import time
from pathlib import Path

RUN_ID_RE = re.compile(r"^[a-f0-9]{16,32}$")
ALLOWED_EXECUTABLES = {
    "/bin/bash",
    "/usr/bin/bash",
    "/bin/sh",
    "/usr/bin/python3",
    "/usr/bin/env",  # только для явно разрешённых аргументов не используется оболочкой
}
BASE_DIR = Path("/tmp/local-ai-runner")
MAX_WORKSPACE_BYTES = 64 * 1024 * 1024
MAX_FILES = 2000
MAX_OUTPUT_BYTES = 256 * 1024
MAX_TIMEOUT_MS = 60_000


class RunnerError(Exception):
    pass


def fail(message: str) -> "NoReturn":  # type: ignore[name-defined]
    raise RunnerError(message)


def unit_name(run_id: str) -> str:
    return f"ai-runner-{run_id}.service"


def ensure_base() -> Path:
    BASE_DIR.mkdir(mode=0o700, parents=True, exist_ok=True)
    if BASE_DIR.is_symlink() or not BASE_DIR.is_dir():
        fail("RUNNER_BASE_INVALID")
    try:
        os.chmod(BASE_DIR, 0o700)
    except OSError:
        pass
    return BASE_DIR


def parse_request(raw_path: str) -> dict:
    try:
        data = json.loads(Path(raw_path).read_text(encoding="utf-8"))
    except Exception as exc:  # noqa: BLE001
        fail(f"REQUEST_JSON_INVALID:{type(exc).__name__}")
    if not isinstance(data, dict):
        fail("REQUEST_NOT_OBJECT")
    run_id = data.get("runId")
    if not isinstance(run_id, str) or not RUN_ID_RE.fullmatch(run_id):
        fail("RUN_ID_INVALID")
    source = data.get("workspace")
    if not isinstance(source, str) or not source.startswith("/mnt/") or "\x00" in source or ".." in Path(source).parts:
        fail("WORKSPACE_SOURCE_INVALID")
    command = data.get("command")
    if not isinstance(command, dict):
        fail("COMMAND_INVALID")
    executable = command.get("executable")
    args = command.get("args", [])
    if not isinstance(executable, str) or executable not in ALLOWED_EXECUTABLES:
        fail("EXECUTABLE_NOT_ALLOWED")
    if not isinstance(args, list) or len(args) > 256 or any(not isinstance(arg, str) or "\x00" in arg or len(arg) > 8192 for arg in args):
        fail("ARGS_INVALID")
    cwd = data.get("cwd", ".")
    if not isinstance(cwd, str) or not cwd or cwd.startswith("/") or "\x00" in cwd:
        fail("CWD_INVALID")
    if any(part in ("", ".", "..") for part in Path(cwd).parts):
        fail("CWD_INVALID")
    timeout = data.get("timeoutMs", 5000)
    if not isinstance(timeout, int) or timeout < 100 or timeout > MAX_TIMEOUT_MS:
        fail("TIMEOUT_INVALID")
    limits = data.get("limits", {})
    if not isinstance(limits, dict):
        fail("LIMITS_INVALID")
    memory_mb = limits.get("memoryMb", 256)
    cpu_percent = limits.get("cpuPercent", 100)
    pids = limits.get("pids", 48)
    max_output = limits.get("maxOutputBytes", 65536)
    if not isinstance(memory_mb, int) or not 32 <= memory_mb <= 4096:
        fail("MEMORY_LIMIT_INVALID")
    if not isinstance(cpu_percent, int) or not 5 <= cpu_percent <= 400:
        fail("CPU_LIMIT_INVALID")
    if not isinstance(pids, int) or not 4 <= pids <= 512:
        fail("PIDS_LIMIT_INVALID")
    if not isinstance(max_output, int) or not 256 <= max_output <= MAX_OUTPUT_BYTES:
        fail("OUTPUT_LIMIT_INVALID")
    return {
        "runId": run_id,
        "workspace": source,
        "executable": executable,
        "args": args,
        "cwd": cwd,
        "timeoutMs": timeout,
        "limits": {
            "memoryMb": memory_mb,
            "cpuPercent": cpu_percent,
            "pids": pids,
            "maxOutputBytes": max_output,
        },
    }


def copy_workspace_safely(source_text: str, dest: Path) -> None:
    """Копирует только обычные файлы и каталоги; ссылки и специальные файлы запрещены."""
    source = Path(source_text)
    if source.is_symlink() or not source.is_dir():
        fail("WORKSPACE_SOURCE_NOT_DIRECTORY")
    dest.mkdir(mode=0o755, parents=True, exist_ok=False)
    total_bytes = 0
    total_files = 0
    for root, dirs, files in os.walk(source, topdown=True, followlinks=False):
        root_path = Path(root)
        rel_root = root_path.relative_to(source)
        # os.walk не следует ссылкам, но каталоги-ссылки попадают в dirs.
        for entry in list(dirs) + files:
            candidate = root_path / entry
            try:
                st = os.lstat(candidate)
            except OSError as exc:
                fail(f"WORKSPACE_ENTRY_UNREADABLE:{type(exc).__name__}")
            if stat.S_ISLNK(st.st_mode):
                fail("WORKSPACE_SYMLINK_FORBIDDEN")
            if stat.S_ISDIR(st.st_mode):
                if entry in dirs:
                    target = dest / rel_root / entry
                    target.mkdir(mode=0o755, parents=True, exist_ok=True)
                    continue
            if entry in dirs:
                # Каталог, который не является настоящим каталогом (FIFO/устройство).
                fail("WORKSPACE_SPECIAL_FILE_FORBIDDEN")
            if not stat.S_ISREG(st.st_mode):
                fail("WORKSPACE_SPECIAL_FILE_FORBIDDEN")
            total_files += 1
            total_bytes += st.st_size
            if total_files > MAX_FILES or total_bytes > MAX_WORKSPACE_BYTES:
                fail("WORKSPACE_LIMIT_EXCEEDED")
            target = dest / rel_root / entry
            target.parent.mkdir(mode=0o777, parents=True, exist_ok=True)
            # Копируем через открытый файл, не следуя возможной замене на ссылку.
            fd_in = os.open(candidate, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
            try:
                fd_out = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o666)
                try:
                    while True:
                        chunk = os.read(fd_in, 1024 * 1024)
                        if not chunk:
                            break
                        os.write(fd_out, chunk)
                finally:
                    os.close(fd_out)
                # Сохраняем только execute-бит; остальное доступно uid 65534 в sandbox.
                os.chmod(target, 0o666 | (st.st_mode & 0o111))
            finally:
                os.close(fd_in)
    # Владелец копии — root WSL; внутри namespaces работает uid 65534, поэтому
    # рабочая копия намеренно доступна ему на запись. Наружу она не экспортируется.
    for root, dirs, files in os.walk(dest, topdown=False, followlinks=False):
        for name in files:
            try:
                os.chmod(os.path.join(root, name), 0o666 | (os.lstat(os.path.join(root, name)).st_mode & 0o111))
            except OSError as exc:
                fail(f"WORKSPACE_CHMOD_FAILED:{type(exc).__name__}")
        for name in dirs:
            try:
                os.chmod(os.path.join(root, name), 0o777)
            except OSError as exc:
                fail(f"WORKSPACE_CHMOD_FAILED:{type(exc).__name__}")
    os.chmod(dest, 0o777)


def build_bwrap(req: dict, workspace: Path) -> list[str]:
    cwd = workspace / req["cwd"]
    if cwd.is_symlink() or not cwd.is_dir():
        fail("CWD_NOT_FOUND")
    argv = [
        "bwrap",
        "--unshare-all",
        "--die-with-parent",
        "--new-session",
        "--clearenv",
        "--cap-drop", "ALL",
        "--ro-bind", "/usr", "/usr",
        "--symlink", "usr/bin", "/bin",
        "--symlink", "usr/lib", "/lib",
        "--symlink", "usr/lib64", "/lib64",
        "--symlink", "usr/sbin", "/sbin",
        "--ro-bind", "/etc/passwd", "/etc/passwd",
        "--ro-bind", "/etc/group", "/etc/group",
        "--proc", "/proc",
        "--dev", "/dev",
        "--tmpfs", "/tmp",
        "--tmpfs", "/run",
        "--bind", str(workspace), "/workspace",
        "--chdir", "/workspace/" + req["cwd"],
        "--setenv", "PATH", "/usr/local/bin:/usr/bin:/bin",
        "--setenv", "HOME", "/tmp",
        "--setenv", "TMPDIR", "/tmp",
        "--setenv", "LANG", "C.UTF-8",
        "--uid", "65534",
        "--gid", "65534",
        "--",
        req["executable"],
        *req["args"],
    ]
    return argv


def run_limited(argv: list[str], timeout: int, max_output: int) -> tuple[bytes, bytes, bool]:
    proc = subprocess.Popen(
        argv,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        close_fds=True,
    )
    out = bytearray()
    err = bytearray()
    truncated = False

    def drain(stream, buf):
        nonlocal truncated
        try:
            while True:
                chunk = stream.read(8192)
                if not chunk:
                    return
                room = max_output - len(buf)
                if room > 0:
                    buf.extend(chunk[:room])
                if len(chunk) > room:
                    truncated = True
        finally:
            stream.close()

    t_out = threading.Thread(target=drain, args=(proc.stdout, out), daemon=True)
    t_err = threading.Thread(target=drain, args=(proc.stderr, err), daemon=True)
    t_out.start()
    t_err.start()
    proc.wait()
    t_out.join(timeout=2)
    t_err.join(timeout=2)
    return bytes(out), bytes(err), truncated


def cleanup(run_id: str) -> None:
    unit = unit_name(run_id)
    subprocess.run(
        ["systemctl", "kill", "--kill-who=all", unit],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    subprocess.run(
        ["systemctl", "stop", unit],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    subprocess.run(
        ["systemctl", "reset-failed", unit],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
    )
    work = BASE_DIR / f"work-{run_id}"
    if work.exists() and not work.is_symlink():
        shutil.rmtree(work, ignore_errors=True)
    marker = BASE_DIR / f"cancel-{run_id}"
    try:
        marker.unlink(missing_ok=True)
    except OSError:
        pass


def cancel_marker(run_id: str) -> Path:
    return BASE_DIR / f"cancel-{run_id}"


def systemd_prop(unit: str, prop: str) -> str:
    r = subprocess.run(
        ["systemctl", "show", "-p", prop, "--value", unit],
        capture_output=True, text=True, check=False,
    )
    return r.stdout.strip()


def cancel_and_confirm(run_id: str) -> None:
    """Ставит маркер отмены и подтверждает остановку unit, если он уже создан."""
    ensure_base()
    cancel_marker(run_id).write_text("cancel", encoding="utf-8")
    unit = unit_name(run_id)
    # Маркер закрывает гонку 'отмена до создания unit': main проверит его сам.
    # Короткий цикл закрывает гонку 'unit создаётся прямо сейчас'.
    deadline = time.monotonic() + 2.5
    while time.monotonic() < deadline:
        load_state = systemd_prop(unit, "LoadState")
        active_state = systemd_prop(unit, "ActiveState")
        if active_state in ("active", "activating", "deactivating"):
            cleanup(run_id)
            cancel_marker(run_id).write_text("cancel", encoding="utf-8")
            return
        if load_state != "not-found" and active_state in ("inactive", "failed"):
            cleanup(run_id)
            cancel_marker(run_id).write_text("cancel", encoding="utf-8")
            return
        time.sleep(0.05)
    # Если unit так и не появился, main либо ещё до запуска, либо уже увидел маркер.
    cancel_marker(run_id).write_text("cancel", encoding="utf-8")


def main() -> int:
    if len(sys.argv) == 3 and sys.argv[1] == "--cancel":
        run_id = sys.argv[2]
        if not RUN_ID_RE.fullmatch(run_id):
            print("RUN_ID_INVALID", file=sys.stderr)
            return 64
        try:
            cancel_and_confirm(run_id)
            return 0
        except Exception as exc:  # noqa: BLE001
            print(f"CANCEL_FAILED:{type(exc).__name__}", file=sys.stderr)
            return 1

    if len(sys.argv) != 3:
        print("USAGE: wsl-sandbox-runner.py <request.json> <result.json>", file=sys.stderr)
        return 64

    request_path, result_path = sys.argv[1], sys.argv[2]
    run_id = "unknown"
    unit_started = False
    started = time.monotonic()
    result: dict = {"status": "error", "error": "RUNNER_NOT_INITIALIZED"}
    try:
        req = parse_request(request_path)
        run_id = req["runId"]
        ensure_base()
        work = BASE_DIR / f"work-{run_id}"
        if work.exists():
            cleanup(run_id)
        if work.exists():
            fail("RUNNER_WORKDIR_COLLISION")
        if cancel_marker(run_id).exists():
            fail("RUNNER_CANCELLED")
        copy_workspace_safely(req["workspace"], work)
        if cancel_marker(run_id).exists():
            fail("RUNNER_CANCELLED")
        bwrap_argv = build_bwrap(req, work)
        unit = unit_name(run_id)
        limit = req["limits"]
        runtime_sec = max(1, (req["timeoutMs"] + 999) // 1000 + 1)
        systemd = [
            "systemd-run",
            "--quiet",
            "--wait",
            "--pipe",
            "--unit", unit,
            "--service-type=exec",
            "-p", f"MemoryMax={limit['memoryMb']}M",
            "-p", "MemorySwapMax=0",
            "-p", f"CPUQuota={limit['cpuPercent']}%",
            "-p", f"TasksMax={limit['pids']}",
            "-p", f"RuntimeMaxSec={runtime_sec}",
            "-p", "TimeoutStopSec=2s",
            "-p", "SendSIGKILL=yes",
            "-p", "KillMode=control-group",
            "--",
            *bwrap_argv,
        ]
        unit_started = True
        out, err, truncated = run_limited(systemd, req["timeoutMs"], limit["maxOutputBytes"])
        # Result/ExecMainStatus читаем до reset-failed; systemd-run --wait уже дождался конца.
        main_status = systemd_prop(unit, "ExecMainStatus")
        service_result = systemd_prop(unit, "Result")
        active_state = systemd_prop(unit, "ActiveState")
        duration_ms = int((time.monotonic() - started) * 1000)
        if service_result == "timeout" or duration_ms > req["timeoutMs"] + 500:
            status = "timeout"
            error = "RUNTIME_TIMEOUT"
        else:
            status = "exited"
            error = None
        exit_code = int(main_status) if main_status.lstrip("-").isdigit() else None
        result = {
            "status": status,
            "error": error,
            "exitCode": exit_code,
            "serviceResult": service_result,
            "activeState": active_state,
            "stdout": out.decode("utf-8", "replace"),
            "stderr": err.decode("utf-8", "replace"),
            "truncated": truncated,
            "durationMs": duration_ms,
            "runId": run_id,
        }
    except RunnerError as exc:
        result = {"status": "error", "error": str(exc), "runId": run_id}
    except Exception as exc:  # noqa: BLE001
        result = {"status": "error", "error": f"RUNNER_INTERNAL:{type(exc).__name__}", "runId": run_id}
    finally:
        if RUN_ID_RE.fullmatch(run_id) and unit_started:
            cleanup(run_id)
        elif RUN_ID_RE.fullmatch(run_id):
            work = BASE_DIR / f"work-{run_id}"
            if work.exists() and not work.is_symlink():
                shutil.rmtree(work, ignore_errors=True)
    try:
        tmp = Path(result_path + ".tmp")
        tmp.write_text(json.dumps(result, ensure_ascii=False), encoding="utf-8")
        os.replace(tmp, result_path)
    except Exception as exc:  # noqa: BLE001
        print(f"RESULT_WRITE_FAILED:{type(exc).__name__}", file=sys.stderr)
        return 74
    return 0 if result.get("status") == "exited" else 0


if __name__ == "__main__":
    raise SystemExit(main())
