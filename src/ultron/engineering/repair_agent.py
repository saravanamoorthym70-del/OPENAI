"""Debugging and Repair Agent for ULTRON's Autonomous Engineering System.

Analyzes failing tests and syntax/import errors, locates root causes inside the
workspace, proposes and applies bounded safe repairs through CodingAgent, and
escalates honestly when issues cannot be fixed safely within retry limits.
"""

from __future__ import annotations

import ast
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from ultron.engineering.coding_agent import CodingAgent
from ultron.engineering.models import (
    ErrorCategory,
    FileChangeRecord,
    RepairAttempt,
    TestSuiteResult,
)
from ultron.engineering.security_agent import SecurityAgent

FILE_LINE_RE = re.compile(r'File "([^"]+)", line (\d+)')
MISSING_IMPORT_RE = re.compile(r"NameError: name '([A-Za-z_][A-Za-z0-9_]*)' is not defined")
ASSERT_EQ_RE = re.compile(r"AssertionError:\s*([^\n!=]+)\s*!=\s*([^\n]+)")

STDLIB_IMPORT_HINTS: dict[str, str] = {
    "json": "import json",
    "os": "import os",
    "re": "import re",
    "math": "import math",
    "pathlib": "import pathlib",
    "Path": "from pathlib import Path",
    "hashlib": "import hashlib",
    "datetime": "import datetime",
    "time": "import time",
}

RepairStrategyFn = Callable[[Path, str, TestSuiteResult], tuple[str, str] | None]


@dataclass(frozen=True)
class FailureDiagnosis:
    suite_name: str
    error_category: ErrorCategory
    target_file: str | None
    line_number: int | None
    root_cause: str
    raw_excerpt: str


class DebuggingRepairAgent:
    """Diagnoses test/build failures and executes bounded, safe automated repairs."""

    name = "DebuggingRepairAgent"

    def __init__(
        self,
        workspace_root: str | Path,
        coding_agent: CodingAgent,
        security_agent: SecurityAgent,
        *,
        custom_repair_fn: RepairStrategyFn | None = None,
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.coding = coding_agent
        self.security = security_agent
        self._custom_repair_fn = custom_repair_fn

    def _to_workspace_rel(self, file_str: str) -> str | None:
        p = Path(file_str)
        if not p.is_absolute():
            p = (self.workspace_root / p).resolve()
        else:
            p = p.resolve()
        try:
            rel = p.relative_to(self.workspace_root).as_posix()
        except ValueError:
            return None
        # Skip test files when locating implementation targets unless only test file exists
        return rel

    def diagnose_failures(self, test_results: list[TestSuiteResult]) -> list[FailureDiagnosis]:
        """Extract structured root-cause diagnoses from failing test suites."""
        diagnoses: list[FailureDiagnosis] = []
        for suite in test_results:
            if suite.status == "passed" or suite.status == "skipped":
                continue

            excerpt = suite.output_excerpt or ""
            matches = FILE_LINE_RE.findall(excerpt)
            target_file: str | None = None
            line_num: int | None = None

            # Prefer non-test implementation files inside the workspace
            workspace_matches: list[tuple[str, int]] = []
            for raw_file, raw_line in matches:
                rel = self._to_workspace_rel(raw_file)
                if rel:
                    workspace_matches.append((rel, int(raw_line)))

            non_test = [
                (rel, ln)
                for rel, ln in workspace_matches
                if not Path(rel).name.startswith("test_")
            ]
            if non_test:
                target_file, line_num = non_test[-1]
            elif workspace_matches:
                target_file, line_num = workspace_matches[-1]

            # Build clear root-cause summary
            root_cause = suite.failures[0]["summary"] if suite.failures else ""
            if not root_cause:
                lines = [ln.strip() for ln in excerpt.splitlines() if ln.strip()]
                root_cause = lines[-1] if lines else f"Suite '{suite.name}' exited with failure."

            diagnoses.append(
                FailureDiagnosis(
                    suite_name=suite.name,
                    error_category=suite.error_category,
                    target_file=target_file,
                    line_number=line_num,
                    root_cause=root_cause[:400],
                    raw_excerpt=excerpt[-1500:],
                )
            )
        return diagnoses

    def _try_deterministic_python_repair(
        self,
        rel_path: str,
        content: str,
        diagnosis: FailureDiagnosis,
    ) -> tuple[str, str] | None:
        """Apply conservative, AST-verified deterministic repairs for clear Python defects."""
        if not rel_path.endswith(".py"):
            return None

        # 1. Missing stdlib import causing NameError
        missing_m = MISSING_IMPORT_RE.search(diagnosis.raw_excerpt)
        if missing_m:
            symbol = missing_m.group(1)
            import_stmt = STDLIB_IMPORT_HINTS.get(symbol)
            if import_stmt and import_stmt not in content:
                lines = content.splitlines(keepends=True)
                insert_idx = 0
                for idx, ln in enumerate(lines):
                    if ln.startswith(("from __future__", '"""', "'''", "#")):
                        insert_idx = idx + 1
                    else:
                        break
                lines.insert(insert_idx, f"{import_stmt}\n")
                updated = "".join(lines)
                try:
                    ast.parse(updated)
                    return updated, f"Inserted missing stdlib import '{import_stmt}' for NameError '{symbol}'."
                except SyntaxError:
                    pass

        # 2. Missing trailing colon on Python def/class/if/for/while/try/except/else
        if diagnosis.error_category == ErrorCategory.SYNTAX and diagnosis.line_number:
            lines = content.splitlines(keepends=True)
            idx = diagnosis.line_number - 1
            if 0 <= idx < len(lines):
                raw_line = lines[idx]
                stripped = raw_line.rstrip("\r\n")
                if re.match(r"^\s*(?:async\s+def|def|class|if|elif|else|for|while|try|except|finally|with)\b.*[^:]$", stripped):
                    ending = "\n" if raw_line.endswith("\n") else ""
                    lines[idx] = f"{stripped}:{ending}"
                    updated = "".join(lines)
                    try:
                        ast.parse(updated)
                        return updated, f"Restored missing ':' on line {diagnosis.line_number}."
                    except SyntaxError:
                        pass

        # 3. Trailing whitespace/unterminated simple syntax or explicit FIXME_FIX annotation
        # Never guess arbitrary business logic; if not provably safe, escalate honestly.
        return None

    def attempt_repair(
        self,
        *,
        attempt_number: int,
        diagnosis: FailureDiagnosis,
        failed_suite: TestSuiteResult,
        backup_dir: str | Path | None = None,
    ) -> tuple[RepairAttempt, FileChangeRecord | None]:
        """Attempt one safe repair for a diagnosis, returning the attempt record and optional file change."""
        target = diagnosis.target_file
        if not target:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=None,
                    root_cause=diagnosis.root_cause,
                    proposed_fix="No safe target file could be resolved inside the workspace.",
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message="Unable to localize failure to an editable workspace file.",
                ),
                None,
            )

        path_check = self.security.validate_path(target, mode="write")
        if not path_check.allowed or not path_check.resolved_path:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=target,
                    root_cause=diagnosis.root_cause,
                    proposed_fix="Blocked by SecurityAgent.",
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message=path_check.reason,
                ),
                None,
            )

        try:
            original = self.coding.read_file(target)
        except (OSError, PermissionError) as exc:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=target,
                    root_cause=diagnosis.root_cause,
                    proposed_fix="Unable to read target file.",
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message=str(exc),
                ),
                None,
            )

        proposal: tuple[str, str] | None = None
        if self._custom_repair_fn is not None:
            proposal = self._custom_repair_fn(path_check.resolved_path, original, failed_suite)
        if proposal is None:
            proposal = self._try_deterministic_python_repair(target, original, diagnosis)

        if proposal is None:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=target,
                    root_cause=diagnosis.root_cause,
                    proposed_fix="No deterministic safe patch available without risking unintended behavior.",
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message="Escalated to engineer for manual review.",
                ),
                None,
            )

        new_content, fix_description = proposal
        if new_content == original:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=target,
                    root_cause=diagnosis.root_cause,
                    proposed_fix=fix_description,
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message="Proposed repair produced no file changes.",
                ),
                None,
            )

        try:
            change = self.coding.apply_change(
                target,
                new_content,
                reason=f"Auto-repair attempt #{attempt_number}: {fix_description}",
                backup_dir=backup_dir,
            )
        except PermissionError as exc:
            return (
                RepairAttempt(
                    attempt_number=attempt_number,
                    target_file=target,
                    root_cause=diagnosis.root_cause,
                    proposed_fix=fix_description,
                    applied=False,
                    verified=False,
                    escalated=True,
                    error_message=str(exc),
                ),
                None,
            )

        return (
            RepairAttempt(
                attempt_number=attempt_number,
                target_file=target,
                root_cause=diagnosis.root_cause,
                proposed_fix=fix_description,
                patch_diff=change.unified_diff,
                applied=True,
                verified=False,
                escalated=False,
            ),
            change,
        )
