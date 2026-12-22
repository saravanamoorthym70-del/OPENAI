"""Security Agent for ULTRON's Autonomous Engineering System.

Enforces:
- Strict workspace boundary confinement with symlink escape protection
- Secret file and credential protection
- Secret scanning and redaction across code, logs, and memory
- Command allowlisting and shell injection blocking (argv-only, shell=False)
- Approval gating for destructive, system, credential, or release-publish actions
- Preservation of protected native Ubuntu ULTRON files
- Filesystem permission auditing
"""

from __future__ import annotations

import os
import re
import stat
import uuid
from dataclasses import dataclass
from pathlib import Path

from ultron.engineering.models import RiskLevel, SecurityFinding

PROTECTED_UBUNTU_RELATIVE_PATHS: frozenset[str] = frozenset(
    {
        "src/ultron/server/linux_desktop_control.py",
        "scripts/start-ultron-linux.sh",
        "openultron-ydotoold.service",
        "ubuntu_migration_package/ultron-ubuntu-migration-package.tar.gz",
        "ultron-final-ubuntu-release.tar.gz",
    }
)

SECRET_BASENAME_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"^\.env($|\.(?!example$|sample$|template$).+)", re.IGNORECASE),
    re.compile(r"^(?:.*\.)?secrets\.env$", re.IGNORECASE),
    re.compile(r".*\.(pem|key|p12|pfx|jks|keystore)$", re.IGNORECASE),
    re.compile(r"^(id_rsa|id_ed25519|id_ecdsa|id_dsa)(\.pub)?$", re.IGNORECASE),
    re.compile(r"^agent-pairing\.json$", re.IGNORECASE),
    re.compile(r"^(credentials|service[-_]?account).*\.json$", re.IGNORECASE),
    re.compile(r"^\.npmrc$", re.IGNORECASE),
    re.compile(r"^\.netrc$", re.IGNORECASE),
)

SECRET_DIR_SEGMENTS: frozenset[str] = frozenset(
    {".ssh", ".gnupg", ".aws", ".kube", ".docker", "secrets"}
)

SECRET_CONTENT_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    ("Google API Key", re.compile(r"\bAIza[0-9A-Za-z\-_]{35}\b")),
    ("NVIDIA API Key", re.compile(r"\bnvapi-[0-9A-Za-z\-_]{30,}\b")),
    ("OpenAI/Anthropic Key", re.compile(r"\bsk-(?:proj-|ant-)?[A-Za-z0-9\-_]{20,}\b")),
    ("GitHub Token", re.compile(r"\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b")),
    ("AWS Access Key", re.compile(r"\bAKIA[0-9A-Z]{16}\b")),
    (
        "Private Key Material",
        re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----"),
    ),
    (
        "Hardcoded Secret Assignment",
        re.compile(
            r"(?i)\b(?:api[_-]?key|secret[_-]?key|access[_-]?token|private[_-]?key|auth[_-]?token|password)\b\s*[:=]\s*['\"][^'\"\n]{12,}['\"]"
        ),
    ),
)

UNSAFE_CODE_PATTERNS: tuple[tuple[str, RiskLevel, re.Pattern[str], str], ...] = (
    (
        "Shell execution enabled",
        RiskLevel.HIGH,
        re.compile(r"\bsubprocess\.(?:run|Popen|call|check_output|check_call)\([^)]*shell\s*=\s*True"),
        "Use argv lists with shell=False to prevent command injection.",
    ),
    (
        "Direct os.system shell invocation",
        RiskLevel.HIGH,
        re.compile(r"\bos\.system\s*\("),
        "Replace os.system with subprocess.run([...], shell=False).",
    ),
    (
        "Dynamic eval/exec call",
        RiskLevel.MEDIUM,
        re.compile(r"(?<![.\w])(?:eval|exec)\s*\("),
        "Avoid dynamic code execution on untrusted input.",
    ),
    (
        "World-writable permission mode",
        RiskLevel.HIGH,
        re.compile(r"\b(?:0o?777|0o?666)\b"),
        "Use least-privilege permissions (0o600 for private state, 0o755/0o644 for code).",
    ),
)

SHELL_METACHAR_RE = re.compile(r"[;&|`$><\r\n\x00]")

ALLOWED_COMMANDS: frozenset[str] = frozenset(
    {
        "python",
        "python3",
        "pytest",
        "node",
        "npm",
        "npx",
        "git",
        "tsc",
        "eslint",
        "vitest",
        "tar",
        "sha256sum",
    }
)

ALLOWED_READONLY_GIT_SUBCOMMANDS: frozenset[str] = frozenset(
    {"status", "rev-parse", "diff", "log", "branch", "ls-files", "show"}
)

BLOCKED_GIT_SUBCOMMANDS: frozenset[str] = frozenset(
    {"reset", "clean", "push", "rebase", "filter-branch", "checkout", "restore"}
)

BLOCKED_BINARIES: frozenset[str] = frozenset(
    {
        "sh",
        "bash",
        "zsh",
        "dash",
        "fish",
        "rm",
        "sudo",
        "su",
        "chmod",
        "chown",
        "dd",
        "mkfs",
        "shutdown",
        "reboot",
        "poweroff",
        "kill",
        "killall",
        "pkill",
        "curl",
        "wget",
        "nc",
        "ncat",
        "apt",
        "apt-get",
        "dpkg",
        "snap",
        "systemctl",
    }
)


@dataclass(frozen=True)
class PathValidationResult:
    allowed: bool
    resolved_path: Path | None
    relative_path: str | None
    risk_level: RiskLevel
    requires_approval: bool
    reason: str


@dataclass(frozen=True)
class CommandValidationResult:
    allowed: bool
    risk_level: RiskLevel
    requires_approval: bool
    reason: str


class SecurityAgent:
    """Enforces workspace safety, secret hygiene, command allowlists, and code audits."""

    name = "SecurityAgent"

    def __init__(self, workspace_root: str | Path) -> None:
        self.workspace_root = Path(workspace_root).resolve()

    def _check_no_symlink_escape(self, candidate: Path) -> tuple[bool, str]:
        """Ensure neither candidate nor any ancestor within workspace traverses out via symlink."""
        current = candidate
        checked: list[Path] = []
        while True:
            checked.append(current)
            if current.exists() or current.is_symlink():
                break
            parent = current.parent
            if parent == current:
                break
            current = parent

        for path_item in reversed(checked):
            if path_item.is_symlink():
                target = path_item.resolve()
                try:
                    target.relative_to(self.workspace_root)
                except ValueError:
                    return False, f"Symlink escape blocked: {path_item} points outside workspace"

        resolved = candidate.resolve()
        try:
            resolved.relative_to(self.workspace_root)
        except ValueError:
            return False, f"Workspace boundary violation: {candidate} resolves outside {self.workspace_root}"
        return True, "ok"

    def is_secret_path(self, rel_path: str) -> bool:
        parts = Path(rel_path).parts
        for part in parts[:-1]:
            if part in SECRET_DIR_SEGMENTS:
                return True
        name = Path(rel_path).name
        return any(pattern.match(name) for pattern in SECRET_BASENAME_PATTERNS)

    def is_protected_ubuntu_path(self, rel_path: str) -> bool:
        normalized = rel_path.replace("\\", "/").lstrip("./")
        return normalized in PROTECTED_UBUNTU_RELATIVE_PATHS

    def validate_path(
        self,
        raw_path: str | Path,
        *,
        mode: str = "read",
        allow_protected_write: bool = False,
    ) -> PathValidationResult:
        """Validate a filesystem path for read, write, or delete operations."""
        raw_str = str(raw_path)
        if not raw_str or "\x00" in raw_str:
            return PathValidationResult(
                allowed=False,
                resolved_path=None,
                relative_path=None,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=False,
                reason="Empty or null-byte path is forbidden.",
            )

        candidate = Path(raw_str)
        if not candidate.is_absolute():
            candidate = self.workspace_root / candidate

        ok, msg = self._check_no_symlink_escape(candidate)
        if not ok:
            return PathValidationResult(
                allowed=False,
                resolved_path=None,
                relative_path=None,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=False,
                reason=msg,
            )

        resolved = candidate.resolve()
        rel = resolved.relative_to(self.workspace_root).as_posix()

        if self.is_secret_path(rel):
            return PathValidationResult(
                allowed=False,
                resolved_path=None,
                relative_path=rel,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=True,
                reason=f"Access to credential or secret file '{rel}' is blocked.",
            )

        if mode in {"write", "delete"} and self.is_protected_ubuntu_path(rel) and not allow_protected_write:
            return PathValidationResult(
                allowed=False,
                resolved_path=resolved,
                relative_path=rel,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=True,
                reason=f"Protected existing ULTRON file '{rel}' cannot be overwritten automatically.",
            )

        if mode == "delete":
            return PathValidationResult(
                allowed=True,
                resolved_path=resolved,
                relative_path=rel,
                risk_level=RiskLevel.HIGH,
                requires_approval=True,
                reason=f"Deleting '{rel}' requires explicit user approval.",
            )

        if mode == "write" and rel.startswith(("scripts/", ".github/", "src/ultron/server/")):
            return PathValidationResult(
                allowed=True,
                resolved_path=resolved,
                relative_path=rel,
                risk_level=RiskLevel.HIGH,
                requires_approval=True,
                reason=f"Modifying operational path '{rel}' requires explicit user approval.",
            )

        return PathValidationResult(
            allowed=True,
            resolved_path=resolved,
            relative_path=rel,
            risk_level=RiskLevel.LOW if mode == "read" else RiskLevel.MEDIUM,
            requires_approval=False,
            reason="Path validated within workspace boundary.",
        )

    def scan_content_for_secrets(
        self, content: str, file_path: str | None = None
    ) -> list[SecurityFinding]:
        """Scan text or source code for exposed API keys, tokens, or private keys."""
        findings: list[SecurityFinding] = []
        if not content:
            return findings

        for idx, line in enumerate(content.splitlines(), start=1):
            # Ignore obvious placeholder/example lines
            lower = line.lower()
            if any(
                marker in lower
                for marker in (
                    "your_api_key",
                    "example",
                    "placeholder",
                    "redacted",
                    "dummy",
                    "test_token_placeholder",
                    "changeme",
                )
            ):
                continue

            for label, pattern in SECRET_CONTENT_PATTERNS:
                if pattern.search(line):
                    findings.append(
                        SecurityFinding(
                            id=f"sec-{uuid.uuid4().hex[:8]}",
                            severity=RiskLevel.CRITICAL,
                            category="secret_exposure",
                            file_path=file_path,
                            line_number=idx,
                            message=f"Potential {label} detected in content.",
                            recommendation="Remove hardcoded secret and load it server-side from environment variables.",
                            blocked=True,
                        )
                    )
        return findings

    def redact_secrets(self, text: str) -> str:
        """Redact potential secrets from command output, logs, or reports."""
        if not text:
            return text
        redacted = text
        for _label, pattern in SECRET_CONTENT_PATTERNS:
            redacted = pattern.sub("[REDACTED]", redacted)
        return redacted

    def validate_command(
        self, argv: list[str], cwd: str | Path | None = None
    ) -> CommandValidationResult:
        """Validate a command argv list against the allowlist and injection rules."""
        if not isinstance(argv, list) or not argv or not all(isinstance(a, str) and a for a in argv):
            return CommandValidationResult(
                allowed=False,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=False,
                reason="Commands must be provided as a non-empty list of non-empty strings (shell=False).",
            )

        if cwd is not None:
            cwd_check = self.validate_path(cwd, mode="read")
            if not cwd_check.allowed:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.CRITICAL,
                    requires_approval=False,
                    reason=f"Invalid command working directory: {cwd_check.reason}",
                )

        binary = Path(argv[0]).name
        if binary in BLOCKED_BINARIES:
            return CommandValidationResult(
                allowed=False,
                risk_level=RiskLevel.CRITICAL,
                requires_approval=True,
                reason=f"Binary '{binary}' is blocked by the engineering safety policy.",
            )

        if binary not in ALLOWED_COMMANDS:
            return CommandValidationResult(
                allowed=False,
                risk_level=RiskLevel.HIGH,
                requires_approval=True,
                reason=f"Binary '{binary}' is not in the approved engineering command allowlist.",
            )

        for arg in argv[1:]:
            if SHELL_METACHAR_RE.search(arg):
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.CRITICAL,
                    requires_approval=False,
                    reason="Shell metacharacters are forbidden in command arguments.",
                )

        if binary == "git":
            if len(argv) < 2:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.MEDIUM,
                    requires_approval=False,
                    reason="git command requires an explicit read-only subcommand.",
                )
            subcmd = argv[1]
            if subcmd in BLOCKED_GIT_SUBCOMMANDS or "--hard" in argv or "--force" in argv:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.CRITICAL,
                    requires_approval=True,
                    reason=f"Destructive git operation 'git {subcmd}' is blocked.",
                )
            if subcmd not in ALLOWED_READONLY_GIT_SUBCOMMANDS:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.HIGH,
                    requires_approval=True,
                    reason=f"Non-read-only git subcommand 'git {subcmd}' requires explicit approval.",
                )
            return CommandValidationResult(
                allowed=True,
                risk_level=RiskLevel.LOW,
                requires_approval=False,
                reason="Read-only git checkpoint inspection approved.",
            )

        if binary in {"python", "python3"}:
            if "-c" in argv[1:]:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.HIGH,
                    requires_approval=True,
                    reason="Inline 'python -c' execution is blocked; run structured module/test commands instead.",
                )
            if "-m" in argv[1:]:
                idx = argv.index("-m")
                mod = argv[idx + 1] if idx + 1 < len(argv) else ""
                if mod in {"unittest", "pytest", "py_compile", "compileall"}:
                    return CommandValidationResult(
                        allowed=True,
                        risk_level=RiskLevel.LOW,
                        requires_approval=False,
                        reason=f"Approved Python verification module '{mod}'.",
                    )
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.HIGH,
                    requires_approval=True,
                    reason=f"Python module '{mod}' is not in the automated verification allowlist.",
                )

        if binary == "npm":
            subcmd = argv[1] if len(argv) > 1 else ""
            if subcmd in {"publish", "install", "i", "uninstall", "link"}:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.HIGH,
                    requires_approval=True,
                    reason=f"'npm {subcmd}' modifies packages or publishes artifacts and requires explicit approval.",
                )
            if "--prefix" in argv:
                p_idx = argv.index("--prefix")
                if p_idx + 1 < len(argv):
                    prefix_check = self.validate_path(argv[p_idx + 1], mode="read")
                    if not prefix_check.allowed:
                        return CommandValidationResult(
                            allowed=False,
                            risk_level=RiskLevel.CRITICAL,
                            requires_approval=False,
                            reason=f"npm --prefix target outside workspace: {prefix_check.reason}",
                        )
            return CommandValidationResult(
                allowed=True,
                risk_level=RiskLevel.LOW,
                requires_approval=False,
                reason="Approved npm script execution.",
            )

        if binary == "node":
            if "-e" in argv[1:] or "--eval" in argv[1:]:
                return CommandValidationResult(
                    allowed=False,
                    risk_level=RiskLevel.HIGH,
                    requires_approval=True,
                    reason="Inline 'node -e' execution is blocked.",
                )
            return CommandValidationResult(
                allowed=True,
                risk_level=RiskLevel.LOW,
                requires_approval=False,
                reason="Approved Node verification command.",
            )

        return CommandValidationResult(
            allowed=True,
            risk_level=RiskLevel.LOW,
            requires_approval=False,
            reason=f"Allowlisted command '{binary}' validated.",
        )

    def audit_code_text(self, content: str, file_path: str) -> list[SecurityFinding]:
        """Run static security checks on source code content."""
        findings = self.scan_content_for_secrets(content, file_path=file_path)
        for idx, line in enumerate(content.splitlines(), start=1):
            stripped = line.strip()
            if stripped.startswith(("#", "//", "*", "\"\"\"", "'''")):
                continue
            for label, severity, pattern, recommendation in UNSAFE_CODE_PATTERNS:
                if pattern.search(line):
                    findings.append(
                        SecurityFinding(
                            id=f"sec-{uuid.uuid4().hex[:8]}",
                            severity=severity,
                            category="unsafe_code_pattern",
                            file_path=file_path,
                            line_number=idx,
                            message=f"{label} detected.",
                            recommendation=recommendation,
                            blocked=severity == RiskLevel.CRITICAL,
                        )
                    )
        return findings

    def audit_workspace_permissions(self) -> list[SecurityFinding]:
        """Inspect workspace files for unsafe permissions (e.g., world-writable files)."""
        findings: list[SecurityFinding] = []
        skip_dirs = {".git", "node_modules", "dist", "__pycache__", ".venv", "venv"}
        for root, dirs, files in os.walk(self.workspace_root):
            dirs[:] = [d for d in dirs if d not in skip_dirs]
            for filename in files:
                full = Path(root) / filename
                if full.is_symlink():
                    try:
                        full.resolve().relative_to(self.workspace_root)
                    except ValueError:
                        rel = full.relative_to(self.workspace_root).as_posix()
                        findings.append(
                            SecurityFinding(
                                id=f"sec-{uuid.uuid4().hex[:8]}",
                                severity=RiskLevel.HIGH,
                                category="symlink_escape",
                                file_path=rel,
                                message=f"Symlink '{rel}' targets a path outside the workspace.",
                                recommendation="Remove or replace out-of-workspace symlinks.",
                                blocked=True,
                            )
                        )
                    continue
                try:
                    mode = stat.S_IMODE(full.stat().st_mode)
                except OSError:
                    continue
                if mode & stat.S_IWOTH:
                    rel = full.relative_to(self.workspace_root).as_posix()
                    findings.append(
                        SecurityFinding(
                            id=f"sec-{uuid.uuid4().hex[:8]}",
                            severity=RiskLevel.MEDIUM,
                            category="filesystem_permissions",
                            file_path=rel,
                            message=f"File '{rel}' is world-writable (mode {oct(mode)}).",
                            recommendation="Restrict permissions with chmod o-w.",
                            blocked=False,
                        )
                    )
        return findings

    def audit_changes(
        self,
        changed_files: list[str],
        *,
        check_workspace_permissions: bool = True,
    ) -> list[SecurityFinding]:
        """Review all modified files plus workspace permission hygiene."""
        findings: list[SecurityFinding] = []
        for rel in changed_files:
            check = self.validate_path(rel, mode="read")
            if not check.allowed or not check.resolved_path:
                findings.append(
                    SecurityFinding(
                        id=f"sec-{uuid.uuid4().hex[:8]}",
                        severity=RiskLevel.CRITICAL,
                        category="workspace_boundary",
                        file_path=rel,
                        message=check.reason,
                        recommendation="Keep all edits inside the dedicated project workspace.",
                        blocked=True,
                    )
                )
                continue
            if check.resolved_path.is_file():
                try:
                    text = check.resolved_path.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue
                findings.extend(self.audit_code_text(text, check.relative_path or rel))
        if check_workspace_permissions:
            findings.extend(self.audit_workspace_permissions())
        return findings
