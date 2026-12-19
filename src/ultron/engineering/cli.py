"""Command-line interface for ULTRON's Autonomous Engineering System."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

from ultron.engineering.orchestrator import EngineeringOrchestrator


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        prog="python3 -m ultron.engineering.cli",
        description="Run ULTRON Autonomous Engineering workflows safely inside a dedicated workspace.",
    )
    parser.add_argument("request", help="Natural-language engineering task request.")
    parser.add_argument("--workspace", default=".", help="Dedicated workspace root directory.")
    parser.add_argument("--user-id", default="cli-operator", help="Operator ID for memory isolation.")
    parser.add_argument("--no-tests", action="store_true", help="Skip automated test execution.")
    parser.add_argument(
        "--include-frontend", action="store_true", help="Include frontend Vitest test suite."
    )
    parser.add_argument(
        "--auto-approve",
        action="store_true",
        help="Automatically approve non-blocked workspace approval prompts.",
    )
    parser.add_argument("--max-retries", type=int, default=3, help="Max automated repair retries.")
    parser.add_argument("--json", action="store_true", help="Print full JSON task report.")
    args = parser.parse_args(argv)

    orchestrator = EngineeringOrchestrator(
        workspace_root=Path(args.workspace).resolve(),
        max_retries=args.max_retries,
    )
    state = orchestrator.start_task(
        request=args.request,
        user_id=args.user_id,
        run_tests=not args.no_tests,
        include_frontend_tests=args.include_frontend,
        auto_approve=args.auto_approve,
        background=False,
    )
    if args.json:
        print(json.dumps(orchestrator.get_report(), indent=2))
    else:
        print(f"Task: {state['task_id']} [{state['status']}]")
        print(state["final_summary"])
        if state["escalation_reason"]:
            print(f"Escalation: {state['escalation_reason']}", file=sys.stderr)
    return 0 if state["status"] == "completed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
