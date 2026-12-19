"""Repository Intelligence Agent for ULTRON's Autonomous Engineering System.

Indexes workspace structure, parses Python AST and TypeScript/JavaScript imports,
extracts project dependencies, detects duplicate modules/symbols, identifies
integration gaps, and discovers runnable test suites.
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
import re
from collections import defaultdict
from pathlib import Path
from typing import Any

from ultron.engineering.models import FileInspectionRecord, RepoIntelligenceReport
from ultron.engineering.security_agent import SecurityAgent

SKIP_DIRS: frozenset[str] = frozenset(
    {
        ".git",
        "node_modules",
        "dist",
        "build",
        "__pycache__",
        ".venv",
        "venv",
        ".mypy_cache",
        ".pytest_cache",
        ".next",
        "target",
        ".ultron-backups",
        ".ultron-staging",
        "ubuntu_migration_package",
        "ubuntu_final_release",
    }
)

EXTENSION_LANGUAGE_MAP: dict[str, str] = {
    ".py": "python",
    ".ts": "typescript",
    ".tsx": "tsx",
    ".js": "javascript",
    ".jsx": "jsx",
    ".rs": "rust",
    ".sh": "shell",
    ".json": "json",
    ".toml": "toml",
    ".yaml": "yaml",
    ".yml": "yaml",
    ".md": "markdown",
    ".css": "css",
    ".html": "html",
}

TS_IMPORT_RE = re.compile(
    r"""(?:import\s+(?:[^'"]+\s+from\s+)?|require\s*\()\s*['"]([^'"]+)['"]"""
)
TS_SYMBOL_RE = re.compile(
    r"""\b(?:export\s+)?(?:async\s+)?(?:function|class|interface|type)\s+([A-Za-z_][A-Za-z0-9_]*)"""
)


class RepositoryIntelligenceAgent:
    """Indexes a workspace to build structural, dependency, and defect intelligence."""

    name = "RepositoryIntelligenceAgent"

    def __init__(self, workspace_root: str | Path, security_agent: SecurityAgent) -> None:
        self.workspace_root = Path(workspace_root).resolve()
        self.security = security_agent

    def _parse_python(self, text: str) -> tuple[list[str], list[str], str | None]:
        imports: list[str] = []
        symbols: list[str] = []
        try:
            tree = ast.parse(text)
        except SyntaxError as exc:
            return imports, symbols, f"SyntaxError at line {exc.lineno}: {exc.msg}"

        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                for alias in node.names:
                    imports.append(alias.name)
            elif isinstance(node, ast.ImportFrom):
                mod = node.module or ""
                if mod:
                    imports.append(mod)
            elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
                symbols.append(node.name)
        return sorted(set(imports)), sorted(set(symbols)), None

    def _parse_ts_js(self, text: str) -> tuple[list[str], list[str]]:
        imports = sorted(set(TS_IMPORT_RE.findall(text)))
        symbols = sorted(set(TS_SYMBOL_RE.findall(text)))
        return imports, symbols

    def _extract_dependencies(self) -> dict[str, list[str]]:
        deps: dict[str, list[str]] = {}
        for pkg_rel in ("package.json", "frontend/package.json"):
            pkg_path = self.workspace_root / pkg_rel
            if pkg_path.is_file():
                try:
                    data = json.loads(pkg_path.read_text(encoding="utf-8"))
                    combined = sorted(
                        set(data.get("dependencies", {}).keys())
                        | set(data.get("devDependencies", {}).keys())
                    )
                    deps[pkg_rel] = combined
                except (OSError, ValueError):
                    pass

        pyproject = self.workspace_root / "pyproject.toml"
        if pyproject.is_file():
            try:
                text = pyproject.read_text(encoding="utf-8", errors="ignore")
                py_deps = re.findall(r'"([a-zA-Z0-9_\-]+)(?:[><=!~].*)?"', text)
                deps["pyproject.toml"] = sorted(set(py_deps))[:80]
            except OSError:
                pass
        return deps

    def _discover_test_suites(self) -> list[dict[str, Any]]:
        suites: list[dict[str, Any]] = []
        if (self.workspace_root / "src" / "ultron" / "engineering").is_dir():
            suites.append(
                {
                    "name": "Python Autonomous Engineering Tests",
                    "runner": "unittest",
                    "command": [
                        "python3",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        "src/ultron/engineering",
                        "-p",
                        "test_*.py",
                        "-v",
                    ],
                }
            )
        if (self.workspace_root / "local_agent" / "test_agent.py").is_file():
            suites.append(
                {
                    "name": "Python Local Linux Agent Tests",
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
                }
            )
        # Generic Python unittest discovery for standalone workspaces/tests
        top_py_tests = sorted(
            p.relative_to(self.workspace_root).as_posix()
            for p in self.workspace_root.glob("test_*.py")
        )
        if top_py_tests or (self.workspace_root / "tests").is_dir():
            target_dir = "tests" if (self.workspace_root / "tests").is_dir() else "."
            suites.append(
                {
                    "name": "Workspace Python Unit Tests",
                    "runner": "unittest",
                    "command": [
                        "python3",
                        "-m",
                        "unittest",
                        "discover",
                        "-s",
                        target_dir,
                        "-p",
                        "test_*.py",
                        "-v",
                    ],
                }
            )

        server_tests = sorted(
            p.relative_to(self.workspace_root).as_posix()
            for p in (self.workspace_root / "server").glob("*.test.ts")
        ) if (self.workspace_root / "server").is_dir() else []
        if server_tests:
            suites.append(
                {
                    "name": "Node Server Tests",
                    "runner": "node-test",
                    "command": ["node", "--experimental-strip-types", "--test", *server_tests],
                }
            )

        if (self.workspace_root / "frontend" / "package.json").is_file():
            suites.append(
                {
                    "name": "Frontend Vitest Suite",
                    "runner": "vitest",
                    "command": ["npm", "--prefix", "frontend", "run", "test", "--", "--run"],
                }
            )
        return suites

    def inspect_repository(self, max_files: int = 250) -> RepoIntelligenceReport:
        """Walk and analyze the workspace safely without touching secret files."""
        languages: dict[str, int] = defaultdict(int)
        inspected: list[FileInspectionRecord] = []
        import_graph: dict[str, list[str]] = {}
        by_stem: dict[str, list[str]] = defaultdict(list)
        symbol_locations: dict[str, list[str]] = defaultdict(list)
        integration_gaps: list[dict[str, Any]] = []
        total_files = 0

        for root, dirs, files in os.walk(self.workspace_root):
            dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS and not d.startswith("."))
            for filename in sorted(files):
                full = Path(root) / filename
                rel = full.relative_to(self.workspace_root).as_posix()
                check = self.security.validate_path(rel, mode="read")
                if not check.allowed:
                    continue

                total_files += 1
                ext = full.suffix.lower()
                lang = EXTENSION_LANGUAGE_MAP.get(ext, "other")
                languages[lang] += 1

                if len(inspected) >= max_files:
                    continue
                if lang not in {"python", "typescript", "tsx", "javascript", "jsx", "shell", "json", "toml"}:
                    continue
                try:
                    size = full.stat().st_size
                except OSError:
                    continue
                if size > 512_000:
                    continue

                try:
                    text = full.read_text(encoding="utf-8", errors="ignore")
                except OSError:
                    continue

                sha = hashlib.sha256(text.encode("utf-8", errors="ignore")).hexdigest()[:16]
                line_count = len(text.splitlines())
                imports: list[str] = []
                symbols: list[str] = []

                if lang == "python":
                    imports, symbols, syntax_err = self._parse_python(text)
                    if syntax_err:
                        integration_gaps.append(
                            {
                                "severity": "high",
                                "category": "syntax_error",
                                "file": rel,
                                "message": syntax_err,
                            }
                        )
                elif lang in {"typescript", "tsx", "javascript", "jsx"}:
                    imports, symbols = self._parse_ts_js(text)

                record = FileInspectionRecord(
                    path=rel,
                    language=lang,
                    size_bytes=size,
                    line_count=line_count,
                    imports=imports[:40],
                    symbols=symbols[:40],
                    sha256=sha,
                )
                inspected.append(record)
                if imports:
                    import_graph[rel] = imports[:40]

                if not filename.startswith("test_") and not filename.endswith((".test.ts", ".test.tsx")):
                    by_stem[full.stem].append(rel)
                    for sym in symbols:
                        if len(sym) >= 6 and not sym.startswith("_"):
                            symbol_locations[sym].append(rel)

                # Detect TODO/FIXME/broken placeholder markers in source files
                if lang in {"python", "typescript", "tsx"} and "FIXME:" in text:
                    integration_gaps.append(
                        {
                            "severity": "medium",
                            "category": "fixme_marker",
                            "file": rel,
                            "message": f"Unresolved FIXME marker found in {rel}.",
                        }
                    )

        duplicates: list[dict[str, Any]] = []
        for stem, paths in sorted(by_stem.items()):
            if len(paths) > 1 and stem not in {"__init__", "index", "types", "utils", "config", "models"}:
                duplicates.append(
                    {
                        "type": "duplicate_module_name",
                        "name": stem,
                        "paths": paths[:8],
                    }
                )
        for sym, paths in sorted(symbol_locations.items()):
            unique_paths = sorted(set(paths))
            if len(unique_paths) > 1:
                duplicates.append(
                    {
                        "type": "duplicate_symbol",
                        "name": sym,
                        "paths": unique_paths[:8],
                    }
                )

        # Integration check: verify server mounts engineering router when present
        server_file = self.workspace_root / "server.ts"
        eng_router = self.workspace_root / "server" / "engineeringRouter.ts"
        if server_file.is_file() and eng_router.is_file():
            srv_text = server_file.read_text(encoding="utf-8", errors="ignore")
            if "engineeringRouter" not in srv_text:
                integration_gaps.append(
                    {
                        "severity": "high",
                        "category": "unwired_route",
                        "file": "server.ts",
                        "message": "server/engineeringRouter.ts exists but is not mounted in server.ts.",
                    }
                )

        dependencies = self._extract_dependencies()
        suites = self._discover_test_suites()
        summary = (
            f"Indexed {len(inspected)} source files out of {total_files} workspace files "
            f"across {len(languages)} languages; discovered {len(suites)} test suites, "
            f"{len(duplicates)} duplicate candidates, and {len(integration_gaps)} integration gaps."
        )
        return RepoIntelligenceReport(
            workspace_root=str(self.workspace_root),
            total_files=total_files,
            languages=dict(sorted(languages.items())),
            dependencies=dependencies,
            inspected_files=inspected,
            import_graph=import_graph,
            duplicate_candidates=duplicates[:25],
            integration_gaps=integration_gaps[:40],
            detected_test_suites=suites,
            summary=summary,
        )
