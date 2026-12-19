"""Data models and enums for ULTRON's Autonomous Engineering System."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from enum import Enum
from typing import Any


def utc_now_iso() -> str:
    """Return an ISO-8601 UTC timestamp."""
    return datetime.now(timezone.utc).isoformat()


class WorkflowStage(str, Enum):
    """Exact 13-stage autonomous software engineering workflow."""

    USER_REQUEST = "user_request"
    TASK_UNDERSTANDING = "task_understanding"
    REPOSITORY_INSPECTION = "repository_inspection"
    ENGINEERING_PLAN = "engineering_plan"
    RISK_AND_PERMISSION_CHECK = "risk_and_permission_check"
    CODE_MODIFICATION = "code_modification"
    AUTOMATED_TESTING = "automated_testing"
    FAILURE_ANALYSIS = "failure_analysis"
    AUTOMATIC_REPAIR = "automatic_repair"
    RETESTING = "retesting"
    SECURITY_REVIEW = "security_review"
    FINAL_VERIFICATION = "final_verification"
    DELIVERABLE = "deliverable"


WORKFLOW_STAGE_ORDER: tuple[WorkflowStage, ...] = (
    WorkflowStage.USER_REQUEST,
    WorkflowStage.TASK_UNDERSTANDING,
    WorkflowStage.REPOSITORY_INSPECTION,
    WorkflowStage.ENGINEERING_PLAN,
    WorkflowStage.RISK_AND_PERMISSION_CHECK,
    WorkflowStage.CODE_MODIFICATION,
    WorkflowStage.AUTOMATED_TESTING,
    WorkflowStage.FAILURE_ANALYSIS,
    WorkflowStage.AUTOMATIC_REPAIR,
    WorkflowStage.RETESTING,
    WorkflowStage.SECURITY_REVIEW,
    WorkflowStage.FINAL_VERIFICATION,
    WorkflowStage.DELIVERABLE,
)


class TaskStatus(str, Enum):
    IDLE = "idle"
    RUNNING = "running"
    PAUSED = "paused"
    AWAITING_APPROVAL = "awaiting_approval"
    COMPLETED = "completed"
    FAILED = "failed"
    CANCELLED = "cancelled"


class RiskLevel(str, Enum):
    LOW = "low"
    MEDIUM = "medium"
    HIGH = "high"
    CRITICAL = "critical"


class ApprovalStatus(str, Enum):
    PENDING = "pending"
    APPROVED = "approved"
    REJECTED = "rejected"


class ErrorCategory(str, Enum):
    NONE = "none"
    SYNTAX = "syntax"
    TYPECHECK = "typecheck"
    LINT = "lint"
    TEST_FAILURE = "test_failure"
    IMPORT_ERROR = "import_error"
    PERMISSION = "permission"
    TIMEOUT = "timeout"
    SECURITY_BLOCKED = "security_blocked"
    RUNTIME = "runtime"


@dataclass
class PlanStep:
    id: str
    stage: WorkflowStage
    agent: str
    title: str
    description: str
    dependencies: list[str] = field(default_factory=list)
    risk_level: RiskLevel = RiskLevel.LOW
    requires_approval: bool = False
    status: str = "pending"  # pending | running | completed | skipped | failed | blocked
    checkpoint_note: str = ""

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["stage"] = self.stage.value
        data["risk_level"] = self.risk_level.value
        return data


@dataclass
class FileInspectionRecord:
    path: str
    language: str
    size_bytes: int
    line_count: int
    imports: list[str] = field(default_factory=list)
    symbols: list[str] = field(default_factory=list)
    sha256: str = ""

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class RepoIntelligenceReport:
    workspace_root: str
    total_files: int
    languages: dict[str, int] = field(default_factory=dict)
    dependencies: dict[str, list[str]] = field(default_factory=dict)
    inspected_files: list[FileInspectionRecord] = field(default_factory=list)
    import_graph: dict[str, list[str]] = field(default_factory=dict)
    duplicate_candidates: list[dict[str, Any]] = field(default_factory=list)
    integration_gaps: list[dict[str, Any]] = field(default_factory=list)
    detected_test_suites: list[dict[str, Any]] = field(default_factory=list)
    summary: str = ""

    def to_dict(self) -> dict[str, Any]:
        return {
            "workspace_root": self.workspace_root,
            "total_files": self.total_files,
            "languages": dict(self.languages),
            "dependencies": dict(self.dependencies),
            "inspected_files": [f.to_dict() for f in self.inspected_files],
            "import_graph": dict(self.import_graph),
            "duplicate_candidates": list(self.duplicate_candidates),
            "integration_gaps": list(self.integration_gaps),
            "detected_test_suites": list(self.detected_test_suites),
            "summary": self.summary,
        }


@dataclass
class FileChangeRecord:
    id: str
    path: str
    action: str  # create | modify | delete
    reason: str
    before_sha256: str | None = None
    after_sha256: str | None = None
    backup_path: str | None = None
    unified_diff: str = ""
    applied: bool = False
    rolled_back: bool = False
    timestamp: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class CommandExecutionRecord:
    id: str
    argv: list[str]
    cwd: str
    exit_code: int | None
    duration_ms: int
    stdout_excerpt: str = ""
    stderr_excerpt: str = ""
    error_category: ErrorCategory = ErrorCategory.NONE
    approved: bool = True
    blocked_reason: str | None = None
    timed_out: bool = False
    cancelled: bool = False
    timestamp: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["error_category"] = self.error_category.value
        return data


@dataclass
class TestSuiteResult:
    name: str
    runner: str
    command: list[str]
    status: str  # passed | failed | skipped | not_run | error
    passed: int = 0
    failed: int = 0
    skipped: int = 0
    duration_ms: int = 0
    failures: list[dict[str, str]] = field(default_factory=list)
    output_excerpt: str = ""
    error_category: ErrorCategory = ErrorCategory.NONE

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["error_category"] = self.error_category.value
        return data


@dataclass
class RepairAttempt:
    attempt_number: int
    target_file: str | None
    root_cause: str
    proposed_fix: str
    patch_diff: str = ""
    applied: bool = False
    verified: bool = False
    escalated: bool = False
    error_message: str = ""
    timestamp: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class SecurityFinding:
    id: str
    severity: RiskLevel
    category: str
    message: str
    file_path: str | None = None
    line_number: int | None = None
    recommendation: str = ""
    blocked: bool = False

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["severity"] = self.severity.value
        return data


@dataclass
class ApprovalRequest:
    id: str
    title: str
    description: str
    category: str
    risk_level: RiskLevel
    affected_paths: list[str] = field(default_factory=list)
    diff_preview: str = ""
    status: ApprovalStatus = ApprovalStatus.PENDING
    created_at: str = field(default_factory=utc_now_iso)
    decided_at: str | None = None
    decision_note: str = ""

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["risk_level"] = self.risk_level.value
        data["status"] = self.status.value
        return data


@dataclass
class GitCheckpoint:
    available: bool
    branch: str = ""
    commit_sha: str = ""
    dirty: bool = False
    status_summary: str = ""
    backup_dir: str = ""
    created_at: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class DeliverableRecord:
    kind: str
    path: str
    sha256: str
    size_bytes: int
    description: str
    verified: bool = False

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class AuditEvent:
    timestamp: str
    stage: WorkflowStage
    agent: str
    action: str
    outcome: str
    details: str = ""

    def to_dict(self) -> dict[str, Any]:
        data = asdict(self)
        data["stage"] = self.stage.value
        return data


@dataclass
class EngineeringMemoryEntry:
    id: str
    user_id: str
    project_id: str
    kind: str  # architecture | decision | task | defect | note
    title: str
    content: str
    tags: list[str] = field(default_factory=list)
    created_at: str = field(default_factory=utc_now_iso)
    updated_at: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)


@dataclass
class EngineeringTaskState:
    task_id: str
    user_id: str
    request: str
    workspace_root: str
    status: TaskStatus = TaskStatus.IDLE
    current_stage: WorkflowStage = WorkflowStage.USER_REQUEST
    active_agent: str = "EngineeringOrchestrator"
    completed_stages: list[WorkflowStage] = field(default_factory=list)
    intent_summary: str = ""
    requested_capabilities: list[str] = field(default_factory=list)
    plan: list[PlanStep] = field(default_factory=list)
    repo_summary: dict[str, Any] = field(default_factory=dict)
    inspected_files: list[FileInspectionRecord] = field(default_factory=list)
    modified_files: list[FileChangeRecord] = field(default_factory=list)
    commands_executed: list[CommandExecutionRecord] = field(default_factory=list)
    test_results: list[TestSuiteResult] = field(default_factory=list)
    repair_attempts: list[RepairAttempt] = field(default_factory=list)
    security_findings: list[SecurityFinding] = field(default_factory=list)
    pending_approvals: list[ApprovalRequest] = field(default_factory=list)
    git_checkpoint: GitCheckpoint | None = None
    rollback_available: bool = False
    deliverables: list[DeliverableRecord] = field(default_factory=list)
    audit_log: list[AuditEvent] = field(default_factory=list)
    retry_count: int = 0
    max_retries: int = 3
    escalation_reason: str | None = None
    final_summary: str = ""
    created_at: str = field(default_factory=utc_now_iso)
    updated_at: str = field(default_factory=utc_now_iso)

    def to_dict(self) -> dict[str, Any]:
        return {
            "task_id": self.task_id,
            "user_id": self.user_id,
            "request": self.request,
            "workspace_root": self.workspace_root,
            "status": self.status.value,
            "current_stage": self.current_stage.value,
            "active_agent": self.active_agent,
            "completed_stages": [s.value for s in self.completed_stages],
            "stage_order": [s.value for s in WORKFLOW_STAGE_ORDER],
            "intent_summary": self.intent_summary,
            "requested_capabilities": list(self.requested_capabilities),
            "plan": [p.to_dict() for p in self.plan],
            "repo_summary": dict(self.repo_summary),
            "inspected_files": [f.to_dict() for f in self.inspected_files],
            "modified_files": [m.to_dict() for m in self.modified_files],
            "commands_executed": [c.to_dict() for c in self.commands_executed],
            "test_results": [t.to_dict() for t in self.test_results],
            "repair_attempts": [r.to_dict() for r in self.repair_attempts],
            "security_findings": [s.to_dict() for s in self.security_findings],
            "pending_approvals": [a.to_dict() for a in self.pending_approvals],
            "git_checkpoint": self.git_checkpoint.to_dict() if self.git_checkpoint else None,
            "rollback_available": self.rollback_available,
            "deliverables": [d.to_dict() for d in self.deliverables],
            "audit_log": [e.to_dict() for e in self.audit_log],
            "retry_count": self.retry_count,
            "max_retries": self.max_retries,
            "escalation_reason": self.escalation_reason,
            "final_summary": self.final_summary,
            "created_at": self.created_at,
            "updated_at": self.updated_at,
        }
