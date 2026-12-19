"""Planning Agent for ULTRON's Autonomous Engineering System.

Translates natural-language engineering requests into structured, checkpointed
13-stage execution plans with dependencies, risk assessments, and approval gates.
"""

from __future__ import annotations

import re
from dataclasses import dataclass
from typing import Any

from ultron.engineering.models import (
    PlanStep,
    RepoIntelligenceReport,
    RiskLevel,
    WorkflowStage,
)


@dataclass(frozen=True)
class TaskIntent:
    summary: str
    capabilities: list[str]
    wants_inspect: bool
    wants_fix: bool
    wants_test: bool
    wants_security_review: bool
    wants_release: bool
    wants_destructive_or_system: bool


class PlanningAgent:
    """Converts natural-language requests into executable, risk-annotated plans."""

    name = "PlanningAgent"

    def analyze_request(self, request: str) -> TaskIntent:
        text = request.strip()
        lower = text.lower()

        wants_inspect = bool(
            re.search(r"\b(inspect|audit|analyze|analyse|scan|find|check|review|index)\b", lower)
        ) or True  # Always inspect before acting
        wants_fix = bool(
            re.search(r"\b(fix|repair|patch|refactor|update|implement|add|build|edit|resolve|modify)\b", lower)
        )
        wants_test = bool(
            re.search(r"\b(test|verify|lint|typecheck|build|check|validate|fix|repair|release)\b", lower)
        )
        wants_security = bool(
            re.search(r"\b(security|audit|secret|permission|safe|release|fix|inspect)\b", lower)
        ) or True
        wants_release = bool(
            re.search(r"\b(release|package|tar\.gz|archive|migration|installer|checksum|bundle)\b", lower)
        )
        wants_destructive = bool(
            re.search(
                r"\b(delete|remove|overwrite|deploy|publish|system package|apt|sudo|chmod|credentials?)\b",
                lower,
            )
        )

        capabilities: list[str] = ["repository_inspection"]
        if wants_fix:
            capabilities.append("code_modification")
        if wants_test:
            capabilities.append("automated_testing")
        if wants_fix or wants_test:
            capabilities.append("automatic_repair")
        if wants_security:
            capabilities.append("security_review")
        if wants_release:
            capabilities.append("release_packaging")

        summary = (
            f"Autonomous engineering task covering {', '.join(capabilities)} "
            f"for request: {text[:160]}"
        )
        return TaskIntent(
            summary=summary,
            capabilities=capabilities,
            wants_inspect=wants_inspect,
            wants_fix=wants_fix,
            wants_test=wants_test,
            wants_security_review=wants_security,
            wants_release=wants_release,
            wants_destructive_or_system=wants_destructive,
        )

    def build_plan(
        self,
        request: str,
        intent: TaskIntent,
        repo_report: RepoIntelligenceReport | None = None,
        *,
        planned_edits: list[dict[str, Any]] | None = None,
    ) -> list[PlanStep]:
        """Produce an ordered plan aligned to the 13-stage workflow."""
        gap_count = len(repo_report.integration_gaps) if repo_report else 0
        suite_count = len(repo_report.detected_test_suites) if repo_report else 0
        has_edits = bool(planned_edits)

        steps: list[PlanStep] = [
            PlanStep(
                id="step-01-understand",
                stage=WorkflowStage.TASK_UNDERSTANDING,
                agent="PlanningAgent",
                title="Parse engineering objective",
                description=intent.summary,
                dependencies=[],
                risk_level=RiskLevel.LOW,
                status="completed",
                checkpoint_note="Intent parsed.",
            ),
            PlanStep(
                id="step-02-inspect",
                stage=WorkflowStage.REPOSITORY_INSPECTION,
                agent="RepositoryIntelligenceAgent",
                title="Index repository, imports, duplicates, and gaps",
                description=(
                    repo_report.summary
                    if repo_report
                    else "Scan workspace structure, dependencies, imports, and integration gaps."
                ),
                dependencies=["step-01-understand"],
                risk_level=RiskLevel.LOW,
                status="completed" if repo_report else "pending",
                checkpoint_note=f"Detected {gap_count} gaps and {suite_count} test suites."
                if repo_report
                else "",
            ),
            PlanStep(
                id="step-03-plan",
                stage=WorkflowStage.ENGINEERING_PLAN,
                agent="PlanningAgent",
                title="Build checkpointed task graph and risk gates",
                description="Sequence code inspection, git checkpoint, edits, testing, repair, security, and release steps.",
                dependencies=["step-02-inspect"],
                risk_level=RiskLevel.LOW,
                status="completed",
                checkpoint_note="Execution plan created.",
            ),
            PlanStep(
                id="step-04-risk",
                stage=WorkflowStage.RISK_AND_PERMISSION_CHECK,
                agent="SecurityAgent",
                title="Validate workspace boundaries, git checkpoint, and approvals",
                description="Verify read-only git checkpoint, secret exclusions, command allowlist, and user approval gates.",
                dependencies=["step-03-plan"],
                risk_level=RiskLevel.HIGH
                if (intent.wants_destructive_or_system or intent.wants_release or has_edits)
                else RiskLevel.MEDIUM,
                requires_approval=bool(intent.wants_destructive_or_system or has_edits),
            ),
            PlanStep(
                id="step-05-modify",
                stage=WorkflowStage.CODE_MODIFICATION,
                agent="CodingAgent",
                title="Inspect files, preview unified diffs, backup, and apply edits",
                description=(
                    f"Apply {len(planned_edits or [])} explicit file modifications with atomic backups."
                    if has_edits
                    else "Prepare safe patches if defects are identified during inspection or testing."
                ),
                dependencies=["step-04-risk"],
                risk_level=RiskLevel.MEDIUM if (has_edits or intent.wants_fix) else RiskLevel.LOW,
                requires_approval=has_edits,
            ),
            PlanStep(
                id="step-06-test",
                stage=WorkflowStage.AUTOMATED_TESTING,
                agent="TestingAgent",
                title="Run discovered test suites, typechecks, and linters",
                description=f"Execute {suite_count} discovered verification suites via TerminalExecutionAgent.",
                dependencies=["step-05-modify"],
                risk_level=RiskLevel.LOW,
            ),
            PlanStep(
                id="step-07-analyze",
                stage=WorkflowStage.FAILURE_ANALYSIS,
                agent="DebuggingRepairAgent",
                title="Analyze failing tests, syntax errors, and lint diagnostics",
                description="Classify failures and trace root causes without requiring manual log copy/paste.",
                dependencies=["step-06-test"],
                risk_level=RiskLevel.LOW,
            ),
            PlanStep(
                id="step-08-repair",
                stage=WorkflowStage.AUTOMATIC_REPAIR,
                agent="DebuggingRepairAgent",
                title="Apply bounded safe repairs within retry limit",
                description="Propose and apply targeted patches up to max retry limit; escalate unresolved failures honestly.",
                dependencies=["step-07-analyze"],
                risk_level=RiskLevel.MEDIUM,
            ),
            PlanStep(
                id="step-09-retest",
                stage=WorkflowStage.RETESTING,
                agent="TestingAgent",
                title="Re-run verification suites after repairs",
                description="Confirm whether automated repairs resolved failing suites without introducing regressions.",
                dependencies=["step-08-repair"],
                risk_level=RiskLevel.LOW,
            ),
            PlanStep(
                id="step-10-security",
                stage=WorkflowStage.SECURITY_REVIEW,
                agent="SecurityAgent",
                title="Audit modified code, secrets, shell usage, and permissions",
                description="Block exposed secrets, unsafe shell invocations, symlink escapes, and protected-file violations.",
                dependencies=["step-09-retest"],
                risk_level=RiskLevel.HIGH,
            ),
            PlanStep(
                id="step-11-verify",
                stage=WorkflowStage.FINAL_VERIFICATION,
                agent="EngineeringOrchestrator",
                title="Compile final verification summary and rollback metadata",
                description="Verify test status, security clearance, backup integrity, and checkpoint readiness.",
                dependencies=["step-10-security"],
                risk_level=RiskLevel.LOW,
            ),
            PlanStep(
                id="step-12-deliverable",
                stage=WorkflowStage.DELIVERABLE,
                agent="ReleaseAgent" if intent.wants_release else "EngineeringOrchestrator",
                title="Generate release package, checksums, and engineering report"
                if intent.wants_release
                else "Produce structured engineering report and audit log",
                description=(
                    "Build additive release archive with SHA-256 checksums, manifest, installer, and rollback script."
                    if intent.wants_release
                    else "Publish final task report and persist architecture/decision summary to Engineering Memory."
                ),
                dependencies=["step-11-verify"],
                risk_level=RiskLevel.HIGH if intent.wants_release else RiskLevel.LOW,
                requires_approval=intent.wants_release,
            ),
        ]
        return steps
