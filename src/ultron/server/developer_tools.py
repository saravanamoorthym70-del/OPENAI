"""Guarded developer workflow tools used by Ultron's voice route.

Project access is limited to ``ULTRON_PROJECT_DIR`` (or this source checkout).
Reads and command output are untrusted context. Code changes are prepared as an
exact git patch and must pass Ultron's per-conversation approval gate.
"""

from __future__ import annotations

import hashlib
import hmac
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

_MAX_READ_BYTES = 256_000
_MAX_DIFF_CHARS = 12_000
_MAX_TEST_SECONDS = 120
_DIFF_PATH = re.compile(r"^(?:diff --git a/|\+\+\+ b/|--- a/)([^\s]+)", re.M)


def project_root() -> Path:
    configured = os.environ.get("ULTRON_PROJECT_DIR", "").strip()
    root = Path(configured).expanduser() if configured else Path(__file__).resolve().parents[3]
    root = root.resolve()
    if not root.is_dir():
        raise ValueError("The configured project folder does not exist.")
    return root


def _inside_project(value: str, *, must_exist: bool = True) -> Path:
    raw = Path(value).expanduser()
    path = (raw if raw.is_absolute() else project_root() / raw).resolve(strict=must_exist)
    root = project_root()
    if path != root and not path.is_relative_to(root):
        raise ValueError("That path is outside the configured project folder.")
    if must_exist and not path.is_file():
        raise ValueError("That project path is not a regular file.")
    return path


def _git(*args: str, timeout: int = 10, input_text: str | None = None) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["git", "-C", str(project_root()), *args],
        input=input_text,
        capture_output=True,
        text=True,
        timeout=timeout,
        check=False,
    )


def _untrusted(label: str, content: Any) -> dict[str, Any]:
    return {"untrusted": label, "data": content}


def _patch_files(patch: str) -> list[str]:
    if "GIT binary patch" in patch or "Binary files " in patch:
        raise ValueError("Binary file changes are not supported by the voice patch workflow.")
    files = list(dict.fromkeys(_DIFF_PATH.findall(patch)))
    if not patch.strip() or not files:
        raise ValueError("Provide a unified git diff that changes project files.")
    root = project_root()
    for name in files:
        if name == "/dev/null" or Path(name).is_absolute() or ".." in Path(name).parts:
            raise ValueError("The patch contains a path outside the project.")
        if ".git" in Path(name).parts:
            raise ValueError("The patch cannot modify Git metadata.")
        target = (root / name).resolve()
        if target != root and not target.is_relative_to(root):
            raise ValueError("The patch contains a path outside the project.")
        from ultron.security.file_policy import is_sensitive_file

        if is_sensitive_file(target):
            raise ValueError("The patch cannot modify a sensitive file.")
    return files


TOOLS = [
    {"type": "function", "function": {"name": "developer_project_status", "description": "Inspect the configured code project: current Git branch, modified files and latest commit. Read only.", "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "developer_search", "description": "Search source files in the configured project using ripgrep. Returns matching paths and line numbers; search text is treated as data.", "parameters": {"type": "object", "properties": {"query": {"type": "string"}, "glob": {"type": "string"}}, "required": ["query"]}}},
    {"type": "function", "function": {"name": "developer_read_file", "description": "Read a text file inside the configured project. Sensitive credential files and paths outside the project are blocked.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}, "max_lines": {"type": "integer"}}, "required": ["path"]}}},
    {"type": "function", "function": {"name": "developer_git_diff", "description": "Read the current unstaged and staged Git diff, optionally limited to a project-relative file.", "parameters": {"type": "object", "properties": {"path": {"type": "string"}}}}},
    {"type": "function", "function": {"name": "developer_open_project", "description": "Open the configured project folder in VS Code. Does not run project code.", "parameters": {"type": "object", "properties": {}}}},
    {"type": "function", "function": {"name": "developer_run_tests", "description": "Run pytest for one or more existing test files under the project's tests/ directory. Uses a timeout and reports the real exit status.", "parameters": {"type": "object", "properties": {"paths": {"type": "array", "items": {"type": "string"}}}}}},
    {"type": "function", "function": {"name": "developer_apply_patch", "description": "Prepare a unified git patch for project code changes. Ultron will show changed files and require approval before applying this exact patch.", "parameters": {"type": "object", "properties": {"patch": {"type": "string"}}, "required": ["patch"]}}},
]
NAMES = {tool["function"]["name"] for tool in TOOLS}


def run(name: str, args: dict[str, Any], said: str = "") -> Any:
    """Run a read-only inspection or prepare a gated project mutation."""
    try:
        if name == "developer_project_status":
            status = _git("status", "--short", timeout=10)
            branch = _git("branch", "--show-current", timeout=10)
            commit = _git("log", "-1", "--format=%h %s", timeout=10)
            if status.returncode or branch.returncode or (commit.returncode and "does not have any commits yet" not in commit.stderr):
                return "This folder is not an accessible Git project."
            return _untrusted("the local project status", {
                "project": project_root().name,
                "branch": branch.stdout.strip(),
                "changes": status.stdout[:6000],
                "latest_commit": commit.stdout.strip() or "(no commits yet)",
            })

        if name == "developer_search":
            query = str(args.get("query", "")).strip()
            if not query or len(query) > 200 or "\x00" in query:
                return "Enter a search phrase under 200 characters."
            rg = shutil.which("rg")
            if not rg:
                return "Project search needs ripgrep (`rg`) installed."
            cmd = [rg, "--line-number", "--no-heading", "--fixed-strings", "--ignore-case", "--max-count", "20", "--glob", "!.git/**"]
            glob = str(args.get("glob", "")).strip()
            if glob:
                if glob.startswith("/") or ".." in Path(glob).parts or "\x00" in glob:
                    return "That search filter is not allowed."
                cmd.extend(["--glob", glob[:120]])
            cmd.extend(["--", query, str(project_root())])
            done = subprocess.run(cmd, capture_output=True, text=True, timeout=15, check=False)
            if done.returncode not in (0, 1):
                return "Project search failed: " + (done.stderr.strip()[:300] or "ripgrep error")
            return _untrusted("project search results", done.stdout[:8000] or "No matches.")

        if name == "developer_read_file":
            path = _inside_project(str(args.get("path", "")))
            from ultron.security.file_policy import is_sensitive_file

            if is_sensitive_file(path):
                return "That file is marked sensitive and cannot be read."
            if path.stat().st_size > _MAX_READ_BYTES:
                return f"That file is larger than the {_MAX_READ_BYTES // 1024} KB read limit."
            data = path.read_text(encoding="utf-8")
            try:
                max_lines = max(1, min(int(args.get("max_lines", 400)), 1000))
            except (TypeError, ValueError):
                max_lines = 400
            return _untrusted(f"project file {path.relative_to(project_root())}", "\n".join(data.splitlines()[:max_lines]))

        if name == "developer_git_diff":
            path = str(args.get("path", "")).strip()
            if path:
                _inside_project(path, must_exist=False)
                rel = Path(path).expanduser()
                if rel.is_absolute():
                    rel = rel.resolve().relative_to(project_root())
                paths = ["--", rel.as_posix()]
            else:
                paths = []
            unstaged = _git("diff", *paths, timeout=10)
            staged = _git("diff", "--cached", *paths, timeout=10)
            if unstaged.returncode or staged.returncode:
                return "Git could not read the project diff."
            content = (staged.stdout + unstaged.stdout)[:_MAX_DIFF_CHARS]
            return _untrusted("the current project diff", content or "No staged or unstaged changes.")

        if name == "developer_open_project":
            code = shutil.which("code")
            if not code:
                return "VS Code's `code` command is unavailable. Install/enable its shell command, then retry."
            try:
                done = subprocess.run([code, "--reuse-window", str(project_root())], capture_output=True, text=True, timeout=12, check=False)
            except subprocess.TimeoutExpired:
                return "VS Code did not respond to the project-open request within 12 seconds."
            if done.returncode:
                detail = (done.stderr or done.stdout).strip()[:300]
                return f"VS Code could not open the project (exit {done.returncode}): {detail or 'launcher failed'}"
            return f"Opened the project folder {project_root().name} in VS Code."

        if name == "developer_run_tests":
            raw_paths = args.get("paths") or []
            if not isinstance(raw_paths, list) or len(raw_paths) > 20:
                return "Provide at most 20 test file paths under tests/."
            paths: list[str] = []
            for value in raw_paths:
                rel = Path(str(value))
                if rel.is_absolute() or ".." in rel.parts or not rel.parts or rel.parts[0] != "tests":
                    return "Tests may only be selected from paths under tests/."
                file_path = _inside_project(rel.as_posix())
                paths.append(file_path.relative_to(project_root()).as_posix())
            if not paths:
                return "Select at least one existing test file under tests/."
            try:
                done = subprocess.run([sys.executable, "-m", "pytest", "-q", *paths], cwd=project_root(), capture_output=True, text=True, timeout=_MAX_TEST_SECONDS, check=False)
                output = (done.stdout + "\n" + done.stderr).strip()
                return _untrusted("real project test output", {"exit_code": done.returncode, "timed_out": False, "output": output[-8000:]})
            except subprocess.TimeoutExpired as exc:
                output = ((exc.stdout or b"").decode(errors="replace") if isinstance(exc.stdout, bytes) else exc.stdout or "")
                return _untrusted("real project test output", {"exit_code": None, "timed_out": True, "output": output[-4000:]})

        if name == "developer_apply_patch":
            patch = str(args.get("patch", ""))
            if len(patch.encode("utf-8")) > 1_000_000:
                return "The patch exceeds the 1 MB limit."
            files = _patch_files(patch)
            digest = hashlib.sha256(patch.encode("utf-8")).hexdigest()
            check = _git("apply", "--check", "--whitespace=nowarn", timeout=10, input_text=patch)
            if check.returncode:
                return "I could not prepare the patch safely: " + (check.stderr.strip()[:500] or "git apply --check failed")
            plus = sum(1 for line in patch.splitlines() if line.startswith("+") and not line.startswith("+++"))
            minus = sum(1 for line in patch.splitlines() if line.startswith("-") and not line.startswith("---"))
            preview = "\n".join(patch.splitlines()[:36])[:2500]
            return {"confirm": f"I prepared a code change for {', '.join(files)} (+{plus}/-{minus} lines). Review the proposed diff below. Say yes to apply this exact patch, or cancel.\n\n{preview}", "action": name, "args": {"patch": patch, "digest": digest, "files": files}}

        return f"Unknown developer action: {name}"
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return f"Developer action failed safely: {type(exc).__name__}: {str(exc)[:300]}"


def execute(action: str, args: dict[str, Any]) -> str:
    """Apply only the exact validated patch attached to the pending approval."""
    if action != "developer_apply_patch":
        return "That developer action cannot be approved."
    patch = str(args.get("patch", ""))
    digest = hashlib.sha256(patch.encode("utf-8")).hexdigest()
    if not patch or not hmac.compare_digest(digest, str(args.get("digest", ""))):
        return "The proposed code change no longer matches the approved patch. Nothing was changed."
    try:
        files = _patch_files(patch)
        check = _git("apply", "--check", "--whitespace=nowarn", timeout=10, input_text=patch)
        if check.returncode:
            return "The project changed since approval, so I did not apply the patch. Review the current diff and prepare it again."
        applied = _git("apply", "--whitespace=nowarn", timeout=10, input_text=patch)
        if applied.returncode:
            return "Git could not apply the approved patch: " + (applied.stderr.strip()[:300] or "unknown error")
        return f"Applied the approved patch to {', '.join(files)}. The changes are ready for review and tests."
    except (OSError, ValueError, subprocess.SubprocessError) as exc:
        return f"Patch application failed safely: {type(exc).__name__}: {str(exc)[:300]}"

