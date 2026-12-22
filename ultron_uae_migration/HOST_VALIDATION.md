# Ubuntu Host Validation Checklist (Pending on Real Host)

1. Confirm `local_agent/ultron_linux_agent.py` is running on port 47821 with Wayland environment variables preserved.
2. Open `/action-center` and run a cross-app workflow: "Find a Python tutorial on YouTube, open VS Code and create a learning notes file about it."
3. Verify Level 2 approval pauses before file creation, approves cleanly, verifies the file exists on disk, and updates cross-app context.
4. Verify voice follow-ups ("continue", "stop", "stop everything", "undo the last change") and duplicate transcript suppression on real microphone input.
