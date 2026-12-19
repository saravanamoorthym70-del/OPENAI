"""Comprehensive automated test suite for ULTRON's Autonomous Engineering System."""

from __future__ import annotations

import os
import stat
import tarfile
import tempfile
import threading
import time
import unittest
from pathlib import Path

from ultron.engineering.coding_agent import CodingAgent
from ultron.engineering.memory import EngineeringMemory
from ultron.engineering.models import ErrorCategory, TaskStatus, WorkflowStage
from ultron.engineering.orchestrator import EngineeringOrchestrator
from ultron.engineering.planning_agent import PlanningAgent
from ultron.engineering.release_agent import ReleaseAgent
from ultron.engineering.repo_intelligence import RepositoryIntelligenceAgent
from ultron.engineering.security_agent import SecurityAgent
from ultron.engineering.terminal_agent import TerminalExecutionAgent


class TestAutonomousEngineeringSystem(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="ultron-eng-test-")
        self.workspace = Path(self._tmp.name) / "workspace"
        self.workspace.mkdir(parents=True, exist_ok=True)
        self.state_dir = Path(self._tmp.name) / "state"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.backups_dir = Path(self._tmp.name) / "backups"
        self.releases_dir = Path(self._tmp.name) / "releases"

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _write(self, rel: str, content: str) -> Path:
        p = self.workspace / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        return p

    # 1. Planning & Intent Understanding
    def test_planning_agent_generates_13_stage_plan(self) -> None:
        planner = PlanningAgent()
        req = "ULTRON, inspect this project, find all problems, fix them, test everything and prepare a release"
        intent = planner.analyze_request(req)
        self.assertTrue(intent.wants_inspect)
        self.assertTrue(intent.wants_fix)
        self.assertTrue(intent.wants_test)
        self.assertTrue(intent.wants_release)
        plan = planner.build_plan(req, intent)
        self.assertGreaterEqual(len(plan), 12)
        stages = {step.stage for step in plan}
        self.assertIn(WorkflowStage.REPOSITORY_INSPECTION, stages)
        self.assertIn(WorkflowStage.SECURITY_REVIEW, stages)
        self.assertIn(WorkflowStage.DELIVERABLE, stages)

    # 2. Repository Intelligence (imports, duplicates, gaps, secret exclusion)
    def test_repository_intelligence_indexes_and_skips_secrets(self) -> None:
        self._write("app/math_ops.py", "import math\ndef compute_norm(x):\n    return math.sqrt(x)\n")
        self._write("lib/math_ops.py", "def compute_norm(x):\n    return x\n")
        self._write("app/broken.py", "def bad_fn(\n    return 1\n")
        self._write(".env", "GEMINI_API_KEY=AIzaSyDummySecretValueThatMustNeverBeRead12345\n")

        sec = SecurityAgent(self.workspace)
        repo = RepositoryIntelligenceAgent(self.workspace, sec)
        report = repo.inspect_repository()

        inspected_paths = {f.path for f in report.inspected_files}
        self.assertIn("app/math_ops.py", inspected_paths)
        self.assertNotIn(".env", inspected_paths)
        self.assertTrue(any(d["name"] == "math_ops" for d in report.duplicate_candidates))
        self.assertTrue(any(g["category"] == "syntax_error" and g["file"] == "app/broken.py" for g in report.integration_gaps))

    # 3. Security Agent enforcement (traversal, symlink, secrets, shell injection, protected Ubuntu files)
    def test_security_agent_blocks_unsafe_paths_secrets_and_commands(self) -> None:
        outside = Path(self._tmp.name) / "outside_secret.txt"
        outside.write_text("top-secret", encoding="utf-8")
        symlink_path = self.workspace / "escape_link.txt"
        symlink_path.symlink_to(outside)

        sec = SecurityAgent(self.workspace)
        self.assertFalse(sec.validate_path("../outside_secret.txt", mode="read").allowed)
        self.assertFalse(sec.validate_path("escape_link.txt", mode="read").allowed)
        self.assertFalse(sec.validate_path(".env.local", mode="read").allowed)
        self.assertFalse(sec.validate_path("src/ultron/server/linux_desktop_control.py", mode="write").allowed)
        self.assertFalse(sec.validate_path("scripts/start-ultron-linux.sh", mode="write").allowed)
        self.assertFalse(sec.validate_path("openultron-ydotoold.service", mode="write").allowed)

        # Command safety & shell injection
        self.assertFalse(sec.validate_command(["rm", "-rf", "/"]).allowed)
        self.assertFalse(sec.validate_command(["bash", "-c", "echo hi"]).allowed)
        self.assertFalse(sec.validate_command(["git", "reset", "--hard", "HEAD~1"]).allowed)
        self.assertFalse(sec.validate_command(["python3", "-m", "unittest; rm -rf /"]).allowed)
        self.assertTrue(sec.validate_command(["git", "status", "--short"]).allowed)
        self.assertTrue(sec.validate_command(["python3", "-m", "unittest", "discover"]).allowed)

        # Secret scanning & redaction
        fake_key = "AIza" + "A" * 35
        findings = sec.scan_content_for_secrets(f'KEY = "{fake_key}"', file_path="app.py")
        self.assertTrue(any(f.blocked for f in findings))
        self.assertNotIn(fake_key, sec.redact_secrets(f"leaked={fake_key}"))

    # 4. Terminal Execution Agent (allowlist, output capture, error classification)
    def test_terminal_agent_executes_allowlisted_and_blocks_unsafe(self) -> None:
        self._write("good.py", "def ok():\n    return 42\n")
        sec = SecurityAgent(self.workspace)
        term = TerminalExecutionAgent(self.workspace, sec)

        blocked = term.run_command(["bash", "-c", "echo pwned"])
        self.assertFalse(blocked.approved)
        self.assertEqual(blocked.error_category, ErrorCategory.SECURITY_BLOCKED)

        ok_res = term.run_command(["python3", "-m", "py_compile", "good.py"])
        self.assertTrue(ok_res.approved)
        self.assertEqual(ok_res.exit_code, 0)
        self.assertEqual(ok_res.error_category, ErrorCategory.NONE)

    # 5. Coding Agent (diff preview, backup, secret block, atomic rollback)
    def test_coding_agent_diff_backup_and_rollback(self) -> None:
        target = self._write("module.py", "VALUE = 1\n")
        sec = SecurityAgent(self.workspace)
        term = TerminalExecutionAgent(self.workspace, sec)
        coder = CodingAgent(self.workspace, sec, term, backup_base_dir=self.backups_dir)

        # Refuse secret writes
        with self.assertRaises(PermissionError):
            coder.apply_change("module.py", f'API = "{"AIza" + "B" * 35}"\n', reason="bad")

        change = coder.apply_change("module.py", "VALUE = 2\n", reason="Update constant")
        self.assertTrue(change.applied)
        self.assertIn("-VALUE = 1", change.unified_diff)
        self.assertIn("+VALUE = 2", change.unified_diff)
        self.assertEqual(target.read_text(encoding="utf-8"), "VALUE = 2\n")

        created = coder.apply_change("new_helper.py", "def hi():\n    return 'hi'\n", reason="Add helper")
        self.assertTrue((self.workspace / "new_helper.py").is_file())

        restored = coder.rollback_changes([change, created])
        self.assertIn("module.py", restored)
        self.assertIn("new_helper.py", restored)
        self.assertEqual(target.read_text(encoding="utf-8"), "VALUE = 1\n")
        self.assertFalse((self.workspace / "new_helper.py").exists())

    # 6. Automatic Repair Loop (diagnoses missing import, repairs safely, retests & passes)
    def test_orchestrator_automatic_repair_fixes_missing_import_and_passes(self) -> None:
        self._write(
            "calc.py",
            "def encode_payload(data):\n    return json.dumps(data)\n",
        )
        self._write(
            "test_calc.py",
            "import unittest\nimport calc\n\n"
            "class TestCalc(unittest.TestCase):\n"
            "    def test_encode(self):\n"
            "        self.assertEqual(calc.encode_payload({'a': 1}), '{\"a\": 1}')\n",
        )

        orch = EngineeringOrchestrator(
            self.workspace,
            memory_storage_path=self.state_dir / "mem.json",
            backup_base_dir=self.backups_dir,
            release_output_dir=self.releases_dir,
            max_retries=3,
        )
        state = orch.start_task(
            request="Inspect this project, fix broken code, and run tests",
            user_id="alice",
            auto_approve=True,
            background=False,
        )

        self.assertEqual(state["status"], TaskStatus.COMPLETED.value)
        self.assertGreaterEqual(len(state["repair_attempts"]), 1)
        self.assertTrue(state["repair_attempts"][0]["applied"])
        self.assertTrue(state["repair_attempts"][0]["verified"])
        self.assertTrue(state["rollback_available"])
        self.assertIn("import json", (self.workspace / "calc.py").read_text(encoding="utf-8"))

        # Verify rollback restores original buggy file cleanly
        rb = orch.rollback()
        self.assertIn("calc.py", rb["restored_files"])
        self.assertNotIn("import json", (self.workspace / "calc.py").read_text(encoding="utf-8"))

    # 7. Retry Limit & Honest Escalation (never fabricates passing tests)
    def test_orchestrator_escalates_honestly_on_unfixable_failure(self) -> None:
        self._write("logic.py", "def answer():\n    return 41\n")
        self._write(
            "test_logic.py",
            "import unittest\nimport logic\n\n"
            "class TestLogic(unittest.TestCase):\n"
            "    def test_answer(self):\n"
            "        self.assertEqual(logic.answer(), 42)\n",
        )

        orch = EngineeringOrchestrator(
            self.workspace,
            memory_storage_path=self.state_dir / "mem.json",
            backup_base_dir=self.backups_dir,
            max_retries=2,
        )
        state = orch.start_task(
            request="Run tests and repair failures",
            user_id="alice",
            auto_approve=True,
            background=False,
        )

        self.assertEqual(state["status"], TaskStatus.FAILED.value)
        self.assertIsNotNone(state["escalation_reason"])
        self.assertTrue(any(r["escalated"] for r in state["repair_attempts"]))
        self.assertTrue(any(t["status"] == "failed" for t in state["test_results"]))

    # 8. Approval Gate (blocks until approved or rejected) & Emergency Stop
    def test_approval_gate_and_emergency_stop(self) -> None:
        self._write("hello.py", "MSG = 'v1'\n")
        orch = EngineeringOrchestrator(
            self.workspace,
            memory_storage_path=self.state_dir / "mem.json",
            backup_base_dir=self.backups_dir,
        )
        orch.start_task(
            request="Update greeting constant",
            user_id="bob",
            planned_edits=[{"path": "hello.py", "content": "MSG = 'v2'\n", "reason": "Bump version"}],
            run_tests=False,
            auto_approve=False,
            background=True,
        )

        # Wait for AWAITING_APPROVAL
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            st = orch.get_state()
            if st["status"] == TaskStatus.AWAITING_APPROVAL.value:
                break
            time.sleep(0.05)

        st = orch.get_state()
        self.assertEqual(st["status"], TaskStatus.AWAITING_APPROVAL.value)
        self.assertEqual(len(st["pending_approvals"]), 1)
        self.assertIn("+MSG = 'v2'", st["pending_approvals"][0]["diff_preview"])

        # Approve and verify completion
        orch.decide_approval(st["pending_approvals"][0]["id"], approve=True)
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            st = orch.get_state()
            if st["status"] == TaskStatus.COMPLETED.value:
                break
            time.sleep(0.05)

        self.assertEqual(st["status"], TaskStatus.COMPLETED.value)
        self.assertEqual((self.workspace / "hello.py").read_text(encoding="utf-8"), "MSG = 'v2'\n")

        # Now verify Emergency Stop cancels a waiting approval gate immediately
        orch.start_task(
            request="Delete old artifacts and update hello",
            user_id="bob",
            planned_edits=[{"path": "hello.py", "content": "MSG = 'v3'\n", "reason": "Test stop"}],
            run_tests=False,
            auto_approve=False,
            background=True,
        )
        deadline = time.monotonic() + 5.0
        while time.monotonic() < deadline:
            if orch.get_state()["status"] == TaskStatus.AWAITING_APPROVAL.value:
                break
            time.sleep(0.05)

        stopped = orch.stop_immediately()
        self.assertEqual(stopped["status"], TaskStatus.CANCELLED.value)
        self.assertEqual((self.workspace / "hello.py").read_text(encoding="utf-8"), "MSG = 'v2'\n")

    # 9. Engineering Memory (user isolation, mode 0600, secret rejection)
    def test_engineering_memory_isolation_permissions_and_secret_rejection(self) -> None:
        mem_file = self.state_dir / "eng_mem.json"
        sec = SecurityAgent(self.workspace)
        mem = EngineeringMemory(storage_path=mem_file, security_agent=sec)

        e1 = mem.remember(
            user_id="alice",
            project_id="ultron",
            kind="decision",
            title="Use stdio JSON-RPC bridge",
            content="Avoid extra permanently open network ports.",
            tags=["architecture"],
        )
        mem.remember(
            user_id="bob",
            project_id="ultron",
            kind="note",
            title="Bob private note",
            content="Only Bob should see this.",
        )

        # File permissions must be 0o600
        mode = stat.S_IMODE(os.stat(mem_file).st_mode)
        self.assertEqual(mode, 0o600)

        # Strict isolation
        alice_items = mem.list_entries(user_id="alice", project_id="ultron")
        bob_items = mem.list_entries(user_id="bob", project_id="ultron")
        self.assertEqual(len(alice_items), 1)
        self.assertEqual(len(bob_items), 1)
        self.assertEqual(alice_items[0]["id"], e1.id)

        # Secret rejection
        with self.assertRaises(PermissionError):
            mem.remember(
                user_id="alice",
                project_id="ultron",
                kind="note",
                title="Oops",
                content=f"GEMINI_API_KEY={'AIza' + 'Z' * 35}",
            )

        # Bob cannot delete Alice's entry
        self.assertFalse(mem.delete_entry(user_id="bob", entry_id=e1.id))
        self.assertTrue(mem.delete_entry(user_id="alice", entry_id=e1.id))
        self.assertEqual(len(mem.list_entries(user_id="alice", project_id="ultron")), 0)

    # 10. Release Agent packaging, checksums, installer, rollback
    def test_release_agent_generates_verified_archive_manifest_and_checksums(self) -> None:
        self._write("src/demo.py", "print('hello')\n")
        self._write("README.md", "# Demo\n")
        sec = SecurityAgent(self.workspace)
        rel = ReleaseAgent(self.workspace, sec)

        deliverables = rel.build_release(
            release_name="demo-release-v1",
            include_relative_paths=["src/demo.py", "README.md"],
            output_dir=self.releases_dir,
        )
        self.assertEqual(len(deliverables), 3)
        archive = deliverables[0]
        self.assertTrue(archive.verified)
        self.assertTrue(Path(archive.path).is_file())
        self.assertEqual(len(archive.sha256), 64)

        with tarfile.open(archive.path, "r:gz") as tar:
            names = set(tar.getnames())
            self.assertIn("demo-release-v1/MANIFEST.txt", names)
            self.assertIn("demo-release-v1/SHA256SUMS.txt", names)
            self.assertIn("demo-release-v1/install.sh", names)
            self.assertIn("demo-release-v1/rollback.sh", names)
            self.assertIn("demo-release-v1/files/src/demo.py", names)


if __name__ == "__main__":
    unittest.main()
