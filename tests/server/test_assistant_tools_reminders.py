from __future__ import annotations

import pytest

from ultron.server import assistant_tools, ultron_safety


def test_reminder_create_list_cancel_persists_in_sqlite(tmp_path, monkeypatch):
    monkeypatch.setattr(ultron_safety, "DB_PATH", tmp_path / "ultron.db")

    created = assistant_tools.run(
        "set_reminder",
        {"text": "check the local build", "in_minutes": 30},
        "remind me in 30 minutes to check the local build",
    )
    assert created.startswith("Reminder set for")

    listed = assistant_tools.run("list_reminders", {}, "")
    assert len(listed["reminders"]) == 1
    reminder = listed["reminders"][0]
    assert reminder["text"] == "check the local build"
    assert assistant_tools.run(
        "list_reminders", {}, ""
    )["reminders"][0]["id"] == reminder["id"]

    cancelled = assistant_tools.run(
        "cancel_reminder", {"id_or_text": str(reminder["id"])}, "cancel reminder"
    )
    assert cancelled.startswith("Cancelled 1")
    assert assistant_tools.run("list_reminders", {}, "")["reminders"] == []


def test_reminder_requires_explicit_request_and_valid_time(tmp_path, monkeypatch):
    monkeypatch.setattr(ultron_safety, "DB_PATH", tmp_path / "ultron.db")
    refused = assistant_tools.run("set_reminder", {"text": "check this", "in_minutes": 2}, "open the app")
    assert "Only set reminders" in refused
    invalid = assistant_tools.run("set_reminder", {"text": "check this", "at": "not a date"}, "remind me")
    assert "I need what to remind about" in invalid
