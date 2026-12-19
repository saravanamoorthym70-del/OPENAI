"""ULTRON Autonomous Engineering System.

Provides a modular, safety-gated autonomous software engineering subsystem:
- EngineeringOrchestrator (13-stage lifecycle coordinator)
- RepositoryIntelligenceAgent (AST/import/dependency/gap indexing)
- PlanningAgent (task decomposition & risk/approval checkpoints)
- CodingAgent (inspect-first editing, unified diff previews, atomic backups & rollback)
- TerminalExecutionAgent (allowlisted argv execution with timeout & error classification)
- TestingAgent (Python/Node/Frontend test, typecheck, lint & build runner)
- DebuggingRepairAgent (root-cause analysis, safe repair loop, retry limits & escalation)
- SecurityAgent (workspace confinement, symlink/secret/injection/permission enforcement)
- ReleaseAgent (additive release staging, checksums, manifests, installer & rollback scripts)
- EngineeringMemory (owner-only mode-0600 isolated engineering knowledge store)
"""

from __future__ import annotations

from ultron.engineering.coding_agent import CodingAgent
from ultron.engineering.memory import EngineeringMemory
from ultron.engineering.models import (
    ApprovalRequest,
    ApprovalStatus,
    AuditEvent,
    CommandExecutionRecord,
    DeliverableRecord,
    EngineeringMemoryEntry,
    EngineeringTaskState,
    ErrorCategory,
    FileChangeRecord,
    FileInspectionRecord,
    GitCheckpoint,
    PlanStep,
    RepairAttempt,
    RiskLevel,
    SecurityFinding,
    TaskStatus,
    TestSuiteResult,
    WorkflowStage,
)
from ultron.engineering.orchestrator import EngineeringOrchestrator
from ultron.engineering.planning_agent import PlanningAgent
from ultron.engineering.release_agent import ReleaseAgent
from ultron.engineering.repair_agent import DebuggingRepairAgent
from ultron.engineering.repo_intelligence import RepositoryIntelligenceAgent
from ultron.engineering.security_agent import SecurityAgent
from ultron.engineering.terminal_agent import TerminalExecutionAgent
from ultron.engineering.testing_agent import TestingAgent

__all__ = [
    "ApprovalRequest",
    "ApprovalStatus",
    "AuditEvent",
    "CodingAgent",
    "CommandExecutionRecord",
    "DebuggingRepairAgent",
    "DeliverableRecord",
    "EngineeringMemory",
    "EngineeringMemoryEntry",
    "EngineeringOrchestrator",
    "EngineeringTaskState",
    "ErrorCategory",
    "FileChangeRecord",
    "FileInspectionRecord",
    "GitCheckpoint",
    "PlanStep",
    "PlanningAgent",
    "ReleaseAgent",
    "RepairAttempt",
    "RepositoryIntelligenceAgent",
    "RiskLevel",
    "SecurityAgent",
    "SecurityFinding",
    "TaskStatus",
    "TerminalExecutionAgent",
    "TestSuiteResult",
    "TestingAgent",
    "WorkflowStage",
]
