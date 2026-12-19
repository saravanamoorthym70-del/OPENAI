"""Engineering Orchestrator for ULTRON's Autonomous Engineering System.

Coordinates all 10 specialized agents through the exact 13-stage workflow:
  USER REQUEST -> TASK UNDERSTANDING -> REPOSITORY INSPECTION ->
  ENGINEERING PLAN -> RISK AND PERMISSION CHECK -> CODE MODIFICATION ->
  AUTOMATED TESTING -> FAILURE ANALYSIS -> AUTOMATIC REPAIR -> RETESTING ->
  SECURITY REVIEW -> FINAL VERIFICATION -> DELIVERABLE

Supports live lifecycle control:
  start_task, pause, resume, stop_immediately, approve_changes, reject_changes,
  rollback, get_state, get_report, list_history, and Engineering Memory CRUD.
"""

from __future__ import annotations

import os
import tempfile
import threading
import time
import uuid
from pathlib import Path
from typing import Any

from ultron.engineering.coding_agent import CodingAgent
from ultron.engineering.memory import EngineeringMemory
from ultron.engineering.models import (
    ApprovalRequest,
    ApprovalStatus,
    AuditEvent,
    EngineeringTaskState,
    RiskLevel,
    TaskStatus,
    WorkflowStage,
    utc_now_iso,
)
from ultron.engineering.planning_agent import PlanningAgent
from ultron.engineering.release_agent import ReleaseAgent
from ultron.engineering.repair_agent import DebuggingRepairAgent, RepairStrategyFn
from ultron.engineering.repo_intelligence import RepositoryIntelligenceAgent
from ultron.engineering.security_agent import SecurityAgent
from ultron.engineering.terminal_agent import TerminalExecutionAgent
from ultron.engineering.testing_agent import TestingAgent


class EngineeringOrchestrator:
    """Central autonomous software engineering coordinator and state machine."""

    name = "EngineeringOrchestrator"

    def __init__(
        self,
        workspace_root: str | Path,
        *,
        memory_storage_path: str | Path | None = None,
        backup_base_dir: str | Path | None = None,
        release_output_dir: str | Path | None = None,
        max_retries: int = 3,
        ephemeral_memory: bool = False,
        custom_repair_fn: RepairStrategyFn | None = None,
    ) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.project_id = self.workspace_root.name or "ultron"
        self.max_retries = max(1, min(int(max_retries), 10))
        self.release_output_dir = (
            Path(release_output_dir).resolve()
            if release_output_dir is not None
            else (Path(tempfile.gettempdir()) / f"ultron-engineering-releases-{os.getuid()}")
        )

        # Initialize all specialized agents
        self.security_agent = SecurityAgent(self.workspace_root)
        self.memory = EngineeringMemory(
            storage_path=memory_storage_path,
            security_agent=self.security_agent,
            ephemeral=ephemeral_memory,
        )
        self.repo_agent = RepositoryIntelligenceAgent(self.workspace_root, self.security_agent)
        self.planning_agent = PlanningAgent()
        self.terminal_agent = TerminalExecutionAgent(self.workspace_root, self.security_agent)
        self.coding_agent = CodingAgent(
            self.workspace_root,
            self.security_agent,
            self.terminal_agent,
            backup_base_dir=backup_base_dir,
        )
        self.testing_agent = TestingAgent(self.workspace_root, self.terminal_agent)
        self.repair_agent = DebuggingRepairAgent(
            self.workspace_root,
            self.coding_agent,
            self.security_agent,
            custom_repair_fn=custom_repair_fn,
        )
        self.release_agent = ReleaseAgent(self.workspace_root, self.security_agent)

        self._lock = threading.RLock()
        self._pause_event = threading.Event()
        self._pause_event.set()  # set == not paused
        self._stop_event = threading.Event()
        self._approval_event = threading.Event()
        self._worker_thread: threading.Thread | None = None

        self._current_state = EngineeringTaskState(
            task_id="idle",
            user_id="system",
            request="",
            workspace_root=str(self.workspace_root),
            status=TaskStatus.IDLE,
            current_stage=WorkflowStage.USER_REQUEST,
            active_agent=self.name,
            max_retries=self.max_retries,
        )
        self._history: list[dict[str, Any]] = []

    def _audit(self, stage: WorkflowStage, agent: str, action: str, outcome: str, details: str = "") -> None:
        with self._lock:
            self._current_state.audit_log.append(
                AuditEvent(
                    timestamp=utc_now_iso(),
                    stage=stage,
                    agent=agent,
                    action=action,
                    outcome=outcome,
                    details=self.security_agent.redact_secrets(details)[:500],
                )
            )
            self._current_state.updated_at = utc_now_iso()

    def _enter_stage(self, stage: WorkflowStage, agent: str) -> None:
        with self._lock:
            self._current_state.current_stage = stage
            self._current_state.active_agent = agent
            self._current_state.updated_at = utc_now_iso()
            for step in self._current_state.plan:
                if step.stage == stage and step.status == "pending":
                    step.status = "running"

    def _complete_stage(self, stage: WorkflowStage, note: str = "") -> None:
        with self._lock:
            if stage not in self._current_state.completed_stages:
                self._current_state.completed_stages.append(stage)
            for step in self._current_state.plan:
                if step.stage == stage:
                    step.status = "completed"
                    if note:
                        step.checkpoint_note = note
            self._current_state.updated_at = utc_now_iso()

    def _check_pause_or_stop(self) -> bool:
        """Wait while paused; return True if cancelled via Emergency Stop."""
        while not self._pause_event.is_set():
            if self._stop_event.is_set():
                return True
            time.sleep(0.05)
        return self._stop_event.is_set()

    def _wait_for_approval(
        self,
        *,
        title: str,
        description: str,
        category: str,
        risk_level: RiskLevel,
        affected_paths: list[str],
        diff_preview: str = "",
        auto_approve: bool = False,
    ) -> ApprovalRequest:
        req = ApprovalRequest(
            id=f"apr-{uuid.uuid4().hex[:8]}",
            title=title,
            description=description,
            category=category,
            risk_level=risk_level,
            affected_paths=affected_paths,
            diff_preview=self.security_agent.redact_secrets(diff_preview)[:4000],
        )
        with self._lock:
            self._current_state.pending_approvals.append(req)
            if auto_approve:
                req.status = ApprovalStatus.APPROVED
                req.decided_at = utc_now_iso()
                req.decision_note = "Pre-approved by task configuration."
                return req
            self._current_state.status = TaskStatus.AWAITING_APPROVAL
            self._approval_event.clear()
            self._current_state.updated_at = utc_now_iso()

        self._audit(
            self._current_state.current_stage,
            self.security_agent.name,
            "approval_requested",
            "pending",
            f"{title} ({risk_level.value})",
        )

        # Wait for explicit approve/reject or emergency stop
        while req.status == ApprovalStatus.PENDING:
            if self._stop_event.is_set():
                req.status = ApprovalStatus.REJECTED
                req.decided_at = utc_now_iso()
                req.decision_note = "Cancelled by Emergency Stop."
                break
            self._approval_event.wait(timeout=0.1)

        with self._lock:
            if not self._stop_event.is_set() and self._current_state.status == TaskStatus.AWAITING_APPROVAL:
                self._current_state.status = TaskStatus.RUNNING
                self._current_state.updated_at = utc_now_iso()
        return req

    def start_task(
        self,
        *,
        request: str,
        user_id: str = "local-operator",
        planned_edits: list[dict[str, Any]] | None = None,
        run_tests: bool = True,
        include_frontend_tests: bool = False,
        auto_approve: bool = False,
        background: bool = True,
        max_retries: int | None = None,
        test_suites_override: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        """Start a new 13-stage autonomous engineering task."""
        clean_req = request.strip()
        if not clean_req:
            raise ValueError("Task request cannot be empty.")

        with self._lock:
            if self._worker_thread is not None and self._worker_thread.is_alive():
                if self._current_state.status in {
                    TaskStatus.RUNNING,
                    TaskStatus.PAUSED,
                    TaskStatus.AWAITING_APPROVAL,
                }:
                    raise RuntimeError("An engineering task is already active. Pause, stop, or wait for completion.")

            task_id = f"eng-{uuid.uuid4().hex[:8]}"
            retries = self.max_retries if max_retries is None else max(1, min(int(max_retries), 10))
            self._stop_event.clear()
            self._pause_event.set()
            self._approval_event.clear()
            self.terminal_agent.reset_cancel()

            self._current_state = EngineeringTaskState(
                task_id=task_id,
                user_id=user_id.strip() or "local-operator",
                request=clean_req,
                workspace_root=str(self.workspace_root),
                status=TaskStatus.RUNNING,
                current_stage=WorkflowStage.USER_REQUEST,
                active_agent=self.name,
                max_retries=retries,
            )

        self._audit(WorkflowStage.USER_REQUEST, self.name, "task_started", "ok", clean_req[:200])
        self._complete_stage(WorkflowStage.USER_REQUEST, "User request accepted.")

        kwargs = {
            "planned_edits": planned_edits or [],
            "run_tests": run_tests,
            "include_frontend_tests": include_frontend_tests,
            "auto_approve": auto_approve,
            "test_suites_override": test_suites_override,
        }

        if background:
            thread = threading.Thread(
                target=self._run_workflow,
                kwargs=kwargs,
                name=f"ultron-eng-{task_id}",
                daemon=True,
            )
            with self._lock:
                self._worker_thread = thread
            thread.start()
            return self.get_state()

        self._run_workflow(**kwargs)
        return self.get_state()

    def _run_workflow(
        self,
        *,
        planned_edits: list[dict[str, Any]],
        run_tests: bool,
        include_frontend_tests: bool,
        auto_approve: bool,
        test_suites_override: list[dict[str, Any]] | None,
    ) -> None:
        state = self._current_state
        try:
            # Stage 2: TASK UNDERSTANDING
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.TASK_UNDERSTANDING, self.planning_agent.name)
            intent = self.planning_agent.analyze_request(state.request)
            with self._lock:
                state.intent_summary = intent.summary
                state.requested_capabilities = list(intent.capabilities)
            self._audit(
                WorkflowStage.TASK_UNDERSTANDING,
                self.planning_agent.name,
                "analyze_request",
                "ok",
                intent.summary,
            )
            self._complete_stage(WorkflowStage.TASK_UNDERSTANDING, "Parsed objective and capabilities.")

            # Stage 3: REPOSITORY INSPECTION
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.REPOSITORY_INSPECTION, self.repo_agent.name)
            repo_report = self.repo_agent.inspect_repository()
            with self._lock:
                state.inspected_files = list(repo_report.inspected_files)
                state.repo_summary = {
                    "total_files": repo_report.total_files,
                    "languages": repo_report.languages,
                    "dependencies": repo_report.dependencies,
                    "duplicate_candidates": repo_report.duplicate_candidates,
                    "integration_gaps": repo_report.integration_gaps,
                    "detected_test_suites": repo_report.detected_test_suites,
                    "summary": repo_report.summary,
                }
            self._audit(
                WorkflowStage.REPOSITORY_INSPECTION,
                self.repo_agent.name,
                "inspect_repository",
                "ok",
                repo_report.summary,
            )
            self._complete_stage(WorkflowStage.REPOSITORY_INSPECTION, repo_report.summary)

            # Stage 4: ENGINEERING PLAN
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.ENGINEERING_PLAN, self.planning_agent.name)
            plan = self.planning_agent.build_plan(
                state.request, intent, repo_report, planned_edits=planned_edits
            )
            with self._lock:
                state.plan = plan
            self._audit(
                WorkflowStage.ENGINEERING_PLAN,
                self.planning_agent.name,
                "build_plan",
                "ok",
                f"Generated {len(plan)} plan steps.",
            )
            self._complete_stage(WorkflowStage.ENGINEERING_PLAN, f"{len(plan)} steps sequenced.")

            # Stage 5: RISK AND PERMISSION CHECK + GIT CHECKPOINT
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.RISK_AND_PERMISSION_CHECK, self.security_agent.name)
            checkpoint = self.coding_agent.create_git_checkpoint(state.task_id)
            with self._lock:
                state.git_checkpoint = checkpoint
            self._audit(
                WorkflowStage.RISK_AND_PERMISSION_CHECK,
                self.coding_agent.name,
                "git_checkpoint",
                "ok" if checkpoint.available else "backup_only",
                checkpoint.status_summary,
            )

            # Preview any explicit planned edits and check safety/approval gates
            validated_previews: list[tuple[dict[str, Any], str]] = []
            combined_diffs: list[str] = []
            affected_paths: list[str] = []
            requires_edit_approval = False

            for edit in planned_edits:
                rel_path = str(edit.get("path", "")).strip()
                new_content = str(edit.get("content", ""))
                reason = str(edit.get("reason", "Planned code edit"))
                pcheck = self.security_agent.validate_path(rel_path, mode="write")
                if not pcheck.allowed:
                    with self._lock:
                        state.security_findings.extend(
                            self.security_agent.audit_changes([rel_path], check_workspace_permissions=False)
                        )
                    self._audit(
                        WorkflowStage.RISK_AND_PERMISSION_CHECK,
                        self.security_agent.name,
                        "path_blocked",
                        "blocked",
                        pcheck.reason,
                    )
                    return self._finalize_failed(f"Blocked by SecurityAgent: {pcheck.reason}")

                preview = self.coding_agent.preview_change(rel_path, new_content, reason=reason)
                validated_previews.append((edit, preview.unified_diff))
                combined_diffs.append(preview.unified_diff)
                affected_paths.append(preview.path)
                if pcheck.requires_approval or not auto_approve:
                    requires_edit_approval = True

            if intent.wants_destructive_or_system and not planned_edits:
                approval = self._wait_for_approval(
                    title="High-risk engineering operation requested",
                    description="The request mentions destructive, system, credential, or deployment actions. Approve to continue under read-safe workspace guardrails, or reject to abort.",
                    category="high_risk_operation",
                    risk_level=RiskLevel.HIGH,
                    affected_paths=[],
                    auto_approve=auto_approve,
                )
                if approval.status != ApprovalStatus.APPROVED:
                    return self._finalize_cancelled("Rejected at high-risk permission gate.")

            if validated_previews and requires_edit_approval:
                approval = self._wait_for_approval(
                    title=f"Approve {len(validated_previews)} workspace file modification(s)",
                    description="Review the unified diff preview before ULTRON modifies files (automatic backups will be created).",
                    category="code_modification",
                    risk_level=RiskLevel.MEDIUM,
                    affected_paths=affected_paths,
                    diff_preview="\n".join(combined_diffs),
                    auto_approve=auto_approve,
                )
                if approval.status != ApprovalStatus.APPROVED:
                    self._audit(
                        WorkflowStage.RISK_AND_PERMISSION_CHECK,
                        self.security_agent.name,
                        "approval_rejected",
                        "rejected",
                        "User rejected proposed code changes.",
                    )
                    validated_previews = []

            self._complete_stage(WorkflowStage.RISK_AND_PERMISSION_CHECK, "Workspace boundaries and approvals checked.")

            # Stage 6: CODE MODIFICATION
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.CODE_MODIFICATION, self.coding_agent.name)
            for edit, _diff in validated_previews:
                if self._check_pause_or_stop():
                    return self._finalize_cancelled()
                change = self.coding_agent.apply_change(
                    str(edit["path"]),
                    str(edit["content"]),
                    reason=str(edit.get("reason", "Planned code edit")),
                    backup_dir=checkpoint.backup_dir,
                )
                with self._lock:
                    state.modified_files.append(change)
                    state.rollback_available = True
                self._audit(
                    WorkflowStage.CODE_MODIFICATION,
                    self.coding_agent.name,
                    f"file_{change.action}",
                    "applied",
                    change.path,
                )
            self._complete_stage(
                WorkflowStage.CODE_MODIFICATION,
                f"Applied {len(state.modified_files)} file modification(s).",
            )

            # Stage 7: AUTOMATED TESTING
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.AUTOMATED_TESTING, self.testing_agent.name)
            suites = (
                test_suites_override
                if test_suites_override is not None
                else (
                    self.testing_agent.discover_suites(include_frontend=include_frontend_tests)
                    if run_tests
                    else []
                )
            )
            test_results, cmds = self.testing_agent.run_all(suites)
            with self._lock:
                state.test_results = list(test_results)
                state.commands_executed.extend(cmds)
            if self._stop_event.is_set():
                return self._finalize_cancelled()
            self._audit(
                WorkflowStage.AUTOMATED_TESTING,
                self.testing_agent.name,
                "run_test_suites",
                "passed" if all(r.status == "passed" for r in test_results) else "failed",
                f"Executed {len(test_results)} suite(s).",
            )
            self._complete_stage(WorkflowStage.AUTOMATED_TESTING, f"Ran {len(test_results)} suite(s).")

            # Stages 8–10: FAILURE ANALYSIS -> AUTOMATIC REPAIR -> RETESTING (bounded retry loop)
            failing_suites = [r for r in test_results if r.status == "failed" or r.status == "error"]
            if failing_suites:
                attempt = 0
                while failing_suites and attempt < state.max_retries:
                    if self._check_pause_or_stop():
                        return self._finalize_cancelled()
                    attempt += 1
                    with self._lock:
                        state.retry_count = attempt

                    # Stage 8: FAILURE ANALYSIS
                    self._enter_stage(WorkflowStage.FAILURE_ANALYSIS, self.repair_agent.name)
                    diagnoses = self.repair_agent.diagnose_failures(failing_suites)
                    self._audit(
                        WorkflowStage.FAILURE_ANALYSIS,
                        self.repair_agent.name,
                        "diagnose_failures",
                        "analyzed",
                        f"Attempt {attempt}: {len(diagnoses)} failing suite(s).",
                    )
                    self._complete_stage(WorkflowStage.FAILURE_ANALYSIS, f"Analyzed {len(diagnoses)} failure(s).")

                    if not diagnoses:
                        break

                    # Stage 9: AUTOMATIC REPAIR
                    if self._check_pause_or_stop():
                        return self._finalize_cancelled()
                    self._enter_stage(WorkflowStage.AUTOMATIC_REPAIR, self.repair_agent.name)
                    repair_record, change = self.repair_agent.attempt_repair(
                        attempt_number=attempt,
                        diagnosis=diagnoses[0],
                        failed_suite=failing_suites[0],
                        backup_dir=checkpoint.backup_dir,
                    )
                    with self._lock:
                        state.repair_attempts.append(repair_record)
                        if change is not None:
                            state.modified_files.append(change)
                            state.rollback_available = True
                    self._audit(
                        WorkflowStage.AUTOMATIC_REPAIR,
                        self.repair_agent.name,
                        "attempt_repair",
                        "applied" if repair_record.applied else "escalated",
                        repair_record.proposed_fix,
                    )
                    self._complete_stage(
                        WorkflowStage.AUTOMATIC_REPAIR,
                        repair_record.proposed_fix,
                    )

                    if not repair_record.applied:
                        with self._lock:
                            state.escalation_reason = (
                                repair_record.error_message
                                or "Automated repair could not safely resolve failure; escalated."
                            )
                        break

                    # Stage 10: RETESTING
                    if self._check_pause_or_stop():
                        return self._finalize_cancelled()
                    self._enter_stage(WorkflowStage.RETESTING, self.testing_agent.name)
                    retest_results, retest_cmds = self.testing_agent.run_all(suites)
                    with self._lock:
                        state.test_results = list(retest_results)
                        state.commands_executed.extend(retest_cmds)
                    if self._stop_event.is_set():
                        return self._finalize_cancelled()

                    failing_suites = [r for r in retest_results if r.status in {"failed", "error"}]
                    repair_record.verified = len(failing_suites) == 0
                    self._audit(
                        WorkflowStage.RETESTING,
                        self.testing_agent.name,
                        "retest_after_repair",
                        "passed" if repair_record.verified else "failed",
                        f"Remaining failing suites: {len(failing_suites)}",
                    )
                    self._complete_stage(
                        WorkflowStage.RETESTING,
                        "All suites passed on retest."
                        if repair_record.verified
                        else f"{len(failing_suites)} suite(s) still failing.",
                    )

                if failing_suites and not state.escalation_reason:
                    with self._lock:
                        state.escalation_reason = (
                            f"Retry limit ({state.max_retries}) reached with {len(failing_suites)} "
                            f"failing test suite(s): {', '.join(s.name for s in failing_suites)}."
                        )
            else:
                self._complete_stage(WorkflowStage.FAILURE_ANALYSIS, "No failures detected.")
                self._complete_stage(WorkflowStage.AUTOMATIC_REPAIR, "No repairs required.")
                self._complete_stage(WorkflowStage.RETESTING, "Initial verification passed.")

            # Stage 11: SECURITY REVIEW
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.SECURITY_REVIEW, self.security_agent.name)
            changed_paths = [m.path for m in state.modified_files if m.applied and not m.rolled_back]
            findings = self.security_agent.audit_changes(changed_paths)
            with self._lock:
                state.security_findings.extend(findings)
            blocking_findings = [f for f in findings if f.blocked]
            self._audit(
                WorkflowStage.SECURITY_REVIEW,
                self.security_agent.name,
                "security_audit",
                "blocked" if blocking_findings else "passed",
                f"Findings: {len(findings)} ({len(blocking_findings)} blocking).",
            )
            self._complete_stage(
                WorkflowStage.SECURITY_REVIEW,
                f"{len(findings)} finding(s), {len(blocking_findings)} blocking.",
            )
            if blocking_findings:
                return self._finalize_failed(
                    f"Security review blocked completion: {blocking_findings[0].message}"
                )

            # Stage 12: FINAL VERIFICATION
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.FINAL_VERIFICATION, self.name)
            all_tests_ok = all(r.status in {"passed", "skipped"} for r in state.test_results)
            self._audit(
                WorkflowStage.FINAL_VERIFICATION,
                self.name,
                "final_verification",
                "verified" if all_tests_ok else "escalated",
                f"Tests ok={all_tests_ok}, modified={len(changed_paths)}, findings={len(findings)}",
            )
            self._complete_stage(
                WorkflowStage.FINAL_VERIFICATION,
                "Verification passed." if all_tests_ok else "Completed with escalated test failures.",
            )

            # Stage 13: DELIVERABLE
            if self._check_pause_or_stop():
                return self._finalize_cancelled()
            self._enter_stage(WorkflowStage.DELIVERABLE, self.release_agent.name if intent.wants_release else self.name)
            if intent.wants_release:
                rel_approval = self._wait_for_approval(
                    title="Approve release package generation",
                    description="Package verified additive files with MANIFEST.txt, SHA256SUMS.txt, dry-run installer, and rollback script.",
                    category="release_packaging",
                    risk_level=RiskLevel.HIGH,
                    affected_paths=changed_paths or [f.path for f in state.inspected_files[:20]],
                    auto_approve=auto_approve,
                )
                if rel_approval.status == ApprovalStatus.APPROVED:
                    include_paths = changed_paths or [f.path for f in state.inspected_files[:25]]
                    deliverables = self.release_agent.build_release(
                        release_name=f"ultron-eng-release-{state.task_id}",
                        include_relative_paths=include_paths,
                        output_dir=self.release_output_dir,
                    )
                    with self._lock:
                        state.deliverables.extend(deliverables)
                    self._audit(
                        WorkflowStage.DELIVERABLE,
                        self.release_agent.name,
                        "build_release",
                        "ok",
                        f"Generated {len(deliverables)} deliverable artifact(s).",
                    )
                else:
                    self._audit(
                        WorkflowStage.DELIVERABLE,
                        self.release_agent.name,
                        "build_release",
                        "rejected",
                        "Release packaging skipped per user rejection.",
                    )

            # Persist structured summary into Engineering Memory
            try:
                self.memory.remember(
                    user_id=state.user_id,
                    project_id=self.project_id,
                    kind="task" if all_tests_ok else "defect",
                    title=f"Task {state.task_id}: {state.request[:80]}",
                    content=(
                        f"Inspected {len(state.inspected_files)} files, modified {len(changed_paths)}, "
                        f"ran {len(state.test_results)} suites, repairs={len(state.repair_attempts)}, "
                        f"security_findings={len(state.security_findings)}. "
                        + (f"Escalation: {state.escalation_reason}" if state.escalation_reason else "Status: verified.")
                    ),
                    tags=["autonomous-engineering", *state.requested_capabilities[:4]],
                )
            except (PermissionError, ValueError):
                pass

            self._complete_stage(WorkflowStage.DELIVERABLE, "Deliverables and report ready.")
            with self._lock:
                state.status = TaskStatus.COMPLETED if all_tests_ok else TaskStatus.FAILED
                state.final_summary = (
                    f"Completed task {state.task_id}: inspected {len(state.inspected_files)} files, "
                    f"modified {len(changed_paths)}, executed {len(state.test_results)} test suite(s), "
                    f"repairs={len(state.repair_attempts)}, security findings={len(state.security_findings)}."
                    + (f" Escalated: {state.escalation_reason}" if state.escalation_reason else "")
                )
                state.updated_at = utc_now_iso()
                self._archive_history(state)
        except Exception as exc:
            self._finalize_failed(f"Unhandled orchestrator error: {exc}")

    def _archive_history(self, state: EngineeringTaskState) -> None:
        snapshot = {
            "task_id": state.task_id,
            "user_id": state.user_id,
            "request": state.request,
            "status": state.status.value,
            "current_stage": state.current_stage.value,
            "modified_count": len([m for m in state.modified_files if m.applied]),
            "tests_run": len(state.test_results),
            "repairs": len(state.repair_attempts),
            "security_findings": len(state.security_findings),
            "deliverables": len(state.deliverables),
            "final_summary": state.final_summary,
            "created_at": state.created_at,
            "updated_at": state.updated_at,
        }
        self._history = [h for h in self._history if h["task_id"] != state.task_id]
        self._history.insert(0, snapshot)
        if len(self._history) > 50:
            self._history = self._history[:50]

    def _finalize_cancelled(self, reason: str = "Stopped immediately by operator.") -> None:
        with self._lock:
            self._current_state.status = TaskStatus.CANCELLED
            self._current_state.final_summary = reason
            self._current_state.updated_at = utc_now_iso()
            self._archive_history(self._current_state)
        self._audit(self._current_state.current_stage, self.name, "cancelled", "cancelled", reason)

    def _finalize_failed(self, reason: str) -> None:
        with self._lock:
            self._current_state.status = TaskStatus.FAILED
            self._current_state.escalation_reason = reason
            self._current_state.final_summary = reason
            self._current_state.updated_at = utc_now_iso()
            self._archive_history(self._current_state)
        self._audit(self._current_state.current_stage, self.name, "failed", "failed", reason)

    # ---- Live Operator Controls ----

    def pause(self) -> dict[str, Any]:
        with self._lock:
            if self._current_state.status == TaskStatus.RUNNING:
                self._pause_event.clear()
                self._current_state.status = TaskStatus.PAUSED
                self._current_state.updated_at = utc_now_iso()
                self._audit(self._current_state.current_stage, self.name, "pause", "paused", "Paused by operator.")
        return self.get_state()

    def resume(self) -> dict[str, Any]:
        with self._lock:
            if self._current_state.status == TaskStatus.PAUSED:
                self._pause_event.set()
                self._current_state.status = TaskStatus.RUNNING
                self._current_state.updated_at = utc_now_iso()
                self._audit(self._current_state.current_stage, self.name, "resume", "running", "Resumed by operator.")
        return self.get_state()

    def stop_immediately(self) -> dict[str, Any]:
        """Emergency Stop: cancel active subprocesses, unblock gates, halt workflow."""
        self._stop_event.set()
        self._pause_event.set()
        self._approval_event.set()
        killed = self.terminal_agent.cancel_active()
        with self._lock:
            for apr in self._current_state.pending_approvals:
                if apr.status == ApprovalStatus.PENDING:
                    apr.status = ApprovalStatus.REJECTED
                    apr.decided_at = utc_now_iso()
                    apr.decision_note = "Cancelled by Emergency Stop."
            if self._current_state.status in {
                TaskStatus.RUNNING,
                TaskStatus.PAUSED,
                TaskStatus.AWAITING_APPROVAL,
            }:
                self._current_state.status = TaskStatus.CANCELLED
                self._current_state.final_summary = (
                    "Emergency Stop triggered; active command terminated."
                    if killed
                    else "Emergency Stop triggered; workflow halted."
                )
                self._current_state.updated_at = utc_now_iso()
                self._archive_history(self._current_state)
        self._audit(
            self._current_state.current_stage,
            self.name,
            "emergency_stop",
            "cancelled",
            f"active_process_terminated={killed}",
        )
        return self.get_state()

    def decide_approval(
        self,
        approval_id: str | None,
        *,
        approve: bool,
        note: str = "",
    ) -> dict[str, Any]:
        with self._lock:
            target: ApprovalRequest | None = None
            for apr in self._current_state.pending_approvals:
                if apr.status == ApprovalStatus.PENDING and (approval_id is None or apr.id == approval_id):
                    target = apr
                    break
            if target is None:
                raise KeyError("No matching pending approval request found.")
            target.status = ApprovalStatus.APPROVED if approve else ApprovalStatus.REJECTED
            target.decided_at = utc_now_iso()
            target.decision_note = note or ("Approved by operator." if approve else "Rejected by operator.")
            self._approval_event.set()
        self._audit(
            self._current_state.current_stage,
            self.security_agent.name,
            "approval_decided",
            target.status.value,
            f"{target.id}: {target.decision_note}",
        )
        return self.get_state()

    def rollback(self) -> dict[str, Any]:
        with self._lock:
            restored = self.coding_agent.rollback_changes(self._current_state.modified_files)
            self._current_state.rollback_available = any(
                m.applied and not m.rolled_back for m in self._current_state.modified_files
            )
            self._current_state.updated_at = utc_now_iso()
        self._audit(
            self._current_state.current_stage,
            self.coding_agent.name,
            "rollback",
            "ok" if restored else "noop",
            f"Restored {len(restored)} file(s): {', '.join(restored)}",
        )
        return {"restored_files": restored, "state": self.get_state()}

    def get_state(self) -> dict[str, Any]:
        with self._lock:
            return self._current_state.to_dict()

    def list_history(self) -> list[dict[str, Any]]:
        with self._lock:
            return list(self._history)

    def get_report(self) -> dict[str, Any]:
        state = self.get_state()
        return {
            "task_id": state["task_id"],
            "status": state["status"],
            "request": state["request"],
            "intent_summary": state["intent_summary"],
            "git_checkpoint": state["git_checkpoint"],
            "files_inspected_count": len(state["inspected_files"]),
            "files_modified": state["modified_files"],
            "commands_executed": state["commands_executed"],
            "test_results": state["test_results"],
            "repair_attempts": state["repair_attempts"],
            "security_findings": state["security_findings"],
            "deliverables": state["deliverables"],
            "rollback_available": state["rollback_available"],
            "escalation_reason": state["escalation_reason"],
            "final_summary": state["final_summary"],
            "generated_at": utc_now_iso(),
        }
