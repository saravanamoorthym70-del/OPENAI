"""Terminal Execution Agent for ULTRON's Autonomous Engineering System.

Executes only SecurityAgent-approved argv commands with shell=False, captures
stdout/stderr automatically, tracks exit codes and duration, classifies errors,
enforces timeouts, and terminates active process trees immediately on Emergency Stop.
"""

from __future__ import annotations

import os
import re
import signal
import subprocess
import threading
import time
import uuid
from pathlib import Path

from ultron.engineering.models import CommandExecutionRecord, ErrorCategory
from ultron.engineering.security_agent import SecurityAgent

MAX_OUTPUT_CHARS = 8000


class TerminalExecutionAgent:
    """Executes allowlisted engineering commands safely without shell injection."""

    name = "TerminalExecutionAgent"

    def __init__(
        self,
        workspace_root: str | Path,
        security_agent: SecurityAgent,
        *,
        default_timeout_s: float = 120.0,
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.security = security_agent
        self.default_timeout_s = default_timeout_s
        self._lock = threading.Lock()
        self._active_proc: subprocess.Popen[str] | None = None
        self._cancel_event = threading.Event()

    def reset_cancel(self) -> None:
        self._cancel_event.clear()

    def cancel_active(self) -> bool:
        """Immediately terminate any running command process group."""
        self._cancel_event.set()
        with self._lock:
            proc = self._active_proc
        if proc is None or proc.poll() is not None:
            return False
        try:
            os.killpg(proc.pid, signal.SIGTERM)
        except OSError:
            try:
                proc.terminate()
            except OSError:
                pass
        try:
            proc.wait(timeout=1.5)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                try:
                    proc.kill()
                except OSError:
                    pass
        return True

    @staticmethod
    def classify_error(exit_code: int | None, stdout: str, stderr: str, *, timed_out: bool = False) -> ErrorCategory:
        if timed_out:
            return ErrorCategory.TIMEOUT
        if exit_code == 0:
            return ErrorCategory.NONE
        combined = f"{stdout}\n{stderr}"
        if re.search(r"SyntaxError|IndentationError|Unexpected token", combined):
            return ErrorCategory.SYNTAX
        if re.search(r"ModuleNotFoundError|ImportError|Cannot find module", combined):
            return ErrorCategory.IMPORT_ERROR
        if re.search(r"error TS\d+|TypeError:|mypy|typecheck", combined):
            return ErrorCategory.TYPECHECK
        if re.search(r"eslint|ruff|flake8|lint error", combined, re.IGNORECASE):
            return ErrorCategory.LINT
        if re.search(r"PermissionError|EACCES|Operation not permitted", combined):
            return ErrorCategory.PERMISSION
        if re.search(r"FAILED|AssertionError|FAIL\s+|not ok \d+|AssertionError", combined):
            return ErrorCategory.TEST_FAILURE
        return ErrorCategory.RUNTIME

    def run_command(
        self,
        argv: list[str],
        *,
        cwd: str | Path | None = None,
        timeout_s: float | None = None,
        extra_env: dict[str, str] | None = None,
        approved_override: bool = False,
    ) -> CommandExecutionRecord:
        """Validate and run an argv command, returning structured output and error classification."""
        run_id = f"cmd-{uuid.uuid4().hex[:8]}"
        target_cwd = Path(cwd).resolve() if cwd is not None else self.workspace_root
        validation = self.security.validate_command(argv, cwd=target_cwd)

        if not validation.allowed and not (approved_override and validation.requires_approval):
            return CommandExecutionRecord(
                id=run_id,
                argv=list(argv),
                cwd=str(target_cwd),
                exit_code=-1,
                duration_ms=0,
                stderr_excerpt=validation.reason,
                error_category=ErrorCategory.SECURITY_BLOCKED,
                approved=False,
                blocked_reason=validation.reason,
            )

        if self._cancel_event.is_set():
            return CommandExecutionRecord(
                id=run_id,
                argv=list(argv),
                cwd=str(target_cwd),
                exit_code=-1,
                duration_ms=0,
                stderr_excerpt="Cancelled before execution by Emergency Stop.",
                error_category=ErrorCategory.NONE,
                approved=True,
                cancelled=True,
            )

        env = os.environ.copy()
        src_path = str(self.workspace_root / "src")
        existing_py = env.get("PYTHONPATH", "")
        env["PYTHONPATH"] = f"{src_path}:{existing_py}" if existing_py else src_path
        if extra_env:
            env.update(extra_env)

        effective_timeout = timeout_s if timeout_s is not None else self.default_timeout_s
        started = time.monotonic()
        stdout = ""
        stderr = ""
        exit_code: int | None = None
        timed_out = False
        cancelled = False

        try:
            proc = subprocess.Popen(
                argv,
                cwd=str(target_cwd),
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                shell=False,
                start_new_session=True,
            )
            with self._lock:
                self._active_proc = proc

            deadline = started + effective_timeout
            while True:
                if self._cancel_event.is_set():
                    cancelled = True
                    self.cancel_active()
                    try:
                        out_rem, err_rem = proc.communicate(timeout=1.0)
                        stdout += out_rem or ""
                        stderr += err_rem or ""
                    except subprocess.TimeoutExpired:
                        pass
                    exit_code = proc.returncode if proc.returncode is not None else -15
                    break

                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    timed_out = True
                    try:
                        os.killpg(proc.pid, signal.SIGTERM)
                    except OSError:
                        proc.terminate()
                    try:
                        out_rem, err_rem = proc.communicate(timeout=1.5)
                        stdout += out_rem or ""
                        stderr += err_rem or ""
                    except subprocess.TimeoutExpired:
                        try:
                            os.killpg(proc.pid, signal.SIGKILL)
                        except OSError:
                            proc.kill()
                        out_rem, err_rem = proc.communicate()
                        stdout += out_rem or ""
                        stderr += err_rem or ""
                    exit_code = -1
                    break

                try:
                    out_rem, err_rem = proc.communicate(timeout=min(0.2, remaining))
                    stdout += out_rem or ""
                    stderr += err_rem or ""
                    exit_code = proc.returncode
                    break
                except subprocess.TimeoutExpired:
                    continue
        except FileNotFoundError as exc:
            stderr = f"Command executable not found: {exc}"
            exit_code = 127
        except OSError as exc:
            stderr = f"OS error running command: {exc}"
            exit_code = -1
        finally:
            with self._lock:
                self._active_proc = None

        duration_ms = int((time.monotonic() - started) * 1000)
        safe_stdout = self.security.redact_secrets(stdout)[-MAX_OUTPUT_CHARS:]
        safe_stderr = self.security.redact_secrets(stderr)[-MAX_OUTPUT_CHARS:]
        category = (
            ErrorCategory.NONE
            if cancelled
            else self.classify_error(exit_code, safe_stdout, safe_stderr, timed_out=timed_out)
        )
        return CommandExecutionRecord(
            id=run_id,
            argv=list(argv),
            cwd=str(target_cwd),
            exit_code=exit_code,
            duration_ms=duration_ms,
            stdout_excerpt=safe_stdout,
            stderr_excerpt=safe_stderr,
            error_category=category,
            approved=True,
            timed_out=timed_out,
            cancelled=cancelled,
        )
