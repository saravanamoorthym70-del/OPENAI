"""Testing Agent for ULTRON's Autonomous Engineering System.

Discovers and runs relevant or full test suites (Python unittest/pytest, Node
test runner, Frontend Vitest, syntax/typecheck/lint checks) via
TerminalExecutionAgent and parses structured pass/fail/skip metrics.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import Any

from ultron.engineering.models import CommandExecutionRecord, ErrorCategory, TestSuiteResult
from ultron.engineering.terminal_agent import TerminalExecutionAgent


class TestingAgent:
    """Discovers and executes automated test, lint, and build suites."""

    name = "TestingAgent"

    def __init__(self, workspace_root: str | Path, terminal_agent: TerminalExecutionAgent) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.terminal = terminal_agent

    def discover_suites(self, *, include_frontend: bool = False) -> list[dict[str, Any]]:
        """Discover runnable verification suites inside the workspace."""
        suites: list[dict[str, Any]] = []

        if (self.workspace_root / "tests").is_dir():
            suites.append(
                {
                    "name": "Python Tests (tests/)",
                    "runner": "unittest",
                    "command": [
                        "python3",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        "tests",
                        "-p",
                        "test_*.py",
                        "-v",
                    ],
                }
            )
        elif list(self.workspace_root.glob("test_*.py")):
            suites.append(
                {
                    "name": "Python Unit Tests",
                    "runner": "unittest",
                    "command": [
                        "python3",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        ".",
                        "-p",
                        "test_*.py",
                        "-v",
                    ],
                }
            )

        if (self.workspace_root / "local_agent" / "test_agent.py").is_file():
            suites.append(
                {
                    "name": "Local Linux Agent Tests",
                    "runner": "unittest",
                    "command": [
                        "python3",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        "local_agent",
                        "-p",
                        "test_*.py",
                        "-v",
                    ],
                    "extra_env": {"ULTRON_EPHEMERAL_TOKEN": "1"},
                }
            )

        server_dir = self.workspace_root / "server"
        if server_dir.is_dir():
            server_tests = sorted(
                p.relative_to(self.workspace_root).as_posix()
                for p in server_dir.glob("*.test.ts")
                if p.name != "engineeringRouter.test.ts"
            )
            if server_tests:
                suites.append(
                    {
                        "name": "Node Server Tests",
                        "runner": "node-test",
                        "command": ["node", "--experimental-strip-types", "--test", *server_tests],
                        "extra_env": {
                            "ULTRON_DISABLE_PERSISTED_PAIRING": "1",
                            "ULTRON_EPHEMERAL_TOKEN": "1",
                            "ULTRON_EPHEMERAL_MEMORY": "1",
                            "ULTRON_EPHEMERAL_AUTH": "1",
                            "ULTRON_EPHEMERAL_AUDIT": "1",
                        },
                    }
                )

        if include_frontend and (self.workspace_root / "frontend" / "package.json").is_file():
            suites.append(
                {
                    "name": "Frontend Vitest Suite",
                    "runner": "vitest",
                    "command": ["npm", "--prefix", "frontend", "run", "test", "--", "--run"],
                }
            )
        return suites

    @staticmethod
    def _parse_unittest_output(combined: str) -> tuple[int, int, int, list[dict[str, str]]]:
        ran_match = re.search(r"Ran\s+(\d+)\s+tests?", combined)
        total = int(ran_match.group(1)) if ran_match else 0
        failures_count = 0
        errors_count = 0
        skipped_count = 0

        fail_m = re.search(r"failures=(\d+)", combined)
        if fail_m:
            failures_count = int(fail_m.group(1))
        err_m = re.search(r"errors=(\d+)", combined)
        if err_m:
            errors_count = int(err_m.group(1))
        skip_m = re.search(r"skipped=(\d+)", combined)
        if skip_m:
            skipped_count = int(skip_m.group(1))

        failed = failures_count + errors_count
        passed = max(0, total - failed - skipped_count)

        failure_details: list[dict[str, str]] = []
        for match in re.finditer(r"^(?:FAIL|ERROR):\s+(.+)$", combined, re.MULTILINE):
            failure_details.append({"test": match.group(1).strip(), "summary": match.group(0).strip()})
        # Also detect syntax/import tracebacks
        if not failure_details and failed > 0:
            for line in combined.splitlines():
                if any(k in line for k in ("SyntaxError", "AssertionError", "ImportError", "ModuleNotFoundError")):
                    failure_details.append({"test": "unittest", "summary": line.strip()})
                    break
        return passed, failed, skipped_count, failure_details[:20]

    @staticmethod
    def _parse_node_test_output(combined: str) -> tuple[int, int, int, list[dict[str, str]]]:
        pass_m = re.search(r"#\s+pass\s+(\d+)", combined)
        fail_m = re.search(r"#\s+fail\s+(\d+)", combined)
        skip_m = re.search(r"#\s+skipped\s+(\d+)", combined)
        passed = int(pass_m.group(1)) if pass_m else 0
        failed = int(fail_m.group(1)) if fail_m else 0
        skipped = int(skip_m.group(1)) if skip_m else 0
        failures: list[dict[str, str]] = []
        for m in re.finditer(r"not ok \d+\s+-\s+(.+)", combined):
            failures.append({"test": m.group(1).strip(), "summary": m.group(0).strip()})
        return passed, failed, skipped, failures[:20]

    @staticmethod
    def _parse_vitest_output(combined: str) -> tuple[int, int, int, list[dict[str, str]]]:
        passed = 0
        failed = 0
        skipped = 0
        m_pass = re.search(r"Tests\s+(?:\d+\s+failed\s+\|\s+)?(\d+)\s+passed", combined)
        if m_pass:
            passed = int(m_pass.group(1))
        m_fail = re.search(r"Tests\s+(\d+)\s+failed", combined)
        if m_fail:
            failed = int(m_fail.group(1))
        failures: list[dict[str, str]] = []
        for m in re.finditer(r"FAIL\s+(.+)", combined):
            failures.append({"test": m.group(1).strip(), "summary": m.group(0).strip()})
        return passed, failed, skipped, failures[:20]

    def run_suite(
        self,
        suite: dict[str, Any],
        *,
        timeout_s: float = 120.0,
    ) -> tuple[TestSuiteResult, CommandExecutionRecord]:
        """Run a single suite via TerminalExecutionAgent and return parsed results."""
        cmd = list(suite["command"])
        runner = str(suite.get("runner", "custom"))
        name = str(suite.get("name", "Test Suite"))
        extra_env = suite.get("extra_env") if isinstance(suite.get("extra_env"), dict) else None

        exec_rec = self.terminal.run_command(cmd, timeout_s=timeout_s, extra_env=extra_env)
        combined = f"{exec_rec.stdout_excerpt}\n{exec_rec.stderr_excerpt}".strip()

        if exec_rec.cancelled:
            return (
                TestSuiteResult(
                    name=name,
                    runner=runner,
                    command=cmd,
                    status="skipped",
                    duration_ms=exec_rec.duration_ms,
                    output_excerpt="Cancelled by Emergency Stop.",
                    error_category=ErrorCategory.NONE,
                ),
                exec_rec,
            )

        if not exec_rec.approved:
            return (
                TestSuiteResult(
                    name=name,
                    runner=runner,
                    command=cmd,
                    status="error",
                    failed=1,
                    duration_ms=exec_rec.duration_ms,
                    failures=[{"test": name, "summary": exec_rec.blocked_reason or "Command blocked"}],
                    output_excerpt=combined[-2000:],
                    error_category=ErrorCategory.SECURITY_BLOCKED,
                ),
                exec_rec,
            )

        if runner == "unittest":
            passed, failed, skipped, failures = self._parse_unittest_output(combined)
        elif runner == "node-test":
            passed, failed, skipped, failures = self._parse_node_test_output(combined)
        elif runner == "vitest":
            passed, failed, skipped, failures = self._parse_vitest_output(combined)
        else:
            passed = 1 if exec_rec.exit_code == 0 else 0
            failed = 0 if exec_rec.exit_code == 0 else 1
            skipped = 0
            failures = [] if exec_rec.exit_code == 0 else [{"test": name, "summary": combined[-400:]}]

        if exec_rec.exit_code != 0 and failed == 0:
            failed = 1
            if not failures:
                failures.append({"test": name, "summary": combined.splitlines()[-1] if combined else "Command exited non-zero"})

        status = "passed" if exec_rec.exit_code == 0 else "failed"
        return (
            TestSuiteResult(
                name=name,
                runner=runner,
                command=cmd,
                status=status,
                passed=passed,
                failed=failed,
                skipped=skipped,
                duration_ms=exec_rec.duration_ms,
                failures=failures,
                output_excerpt=combined[-3000:],
                error_category=exec_rec.error_category,
            ),
            exec_rec,
        )

    def run_all(
        self,
        suites: list[dict[str, Any]] | None = None,
        *,
        include_frontend: bool = False,
        timeout_s: float = 120.0,
    ) -> tuple[list[TestSuiteResult], list[CommandExecutionRecord]]:
        target_suites = suites if suites is not None else self.discover_suites(include_frontend=include_frontend)
        results: list[TestSuiteResult] = []
        commands: list[CommandExecutionRecord] = []
        for suite in target_suites:
            res, cmd = self.run_suite(suite, timeout_s=timeout_s)
            results.append(res)
            commands.append(cmd)
            if cmd.cancelled:
                break
        return results, commands
