"""Regression coverage for the WhatsApp approval and execution lifecycle."""

import pytest

from ultron.server import ultron_brain as brain


class FakeWhatsApp:
    def __init__(self, matches=None, sent=True):
        self.matches = matches if matches is not None else [{"name": "Tamilselvan", "jid": "tamil@s.whatsapp.net"}]
        self.sent = sent
        self.sends = []

    def resolve_whatsapp_contact(self, name):
        return [m for m in self.matches if name.casefold() in m["name"].casefold()]

    def send_whatsapp_verified(self, jid, text, **kwargs):
        self.sends.append((jid, text, kwargs))
        return self.sent


def _turn(text, bridge, conv="wa-regression"):
    return "".join(x for x in brain.reply_events(conv, [{"role": "user", "content": text}], channel_bridge=bridge) if isinstance(x, str))


@pytest.fixture(autouse=True)
def clear_pending():
    brain._DRAFTS.clear()


def test_complete_whatsapp_command_extracts_details_and_requests_approval_once():
    wa = FakeWhatsApp()
    response = _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    assert "Tamilselvan" in response and "Hi" in response
    assert wa.sends == []
    draft = brain._DRAFTS["wa-regression"]
    assert draft["jid"] == "tamil@s.whatsapp.net"
    assert draft["message"] == "Hi"


@pytest.mark.parametrize("approval", ["Yes", "Confirm", "Go ahead", "Proceed", "Send it"])
def test_approval_executes_exact_pending_action_once(approval):
    wa = FakeWhatsApp()
    _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    response = _turn(approval, wa)
    assert "confirmed the message was sent" in response
    assert len(wa.sends) == 1
    assert wa.sends[0][:2] == ("tamil@s.whatsapp.net", "Hi")
    assert "wa-regression" not in brain._DRAFTS


def test_dont_ask_again_is_scoped_to_the_fully_specified_current_action():
    wa = FakeWhatsApp()
    result = _turn("Open WhatsApp and send Tamilselvan a message saying Hi. Don't ask anymore.", wa)
    assert "confirmed the message was sent" in result
    assert len(wa.sends) == 1
    assert not brain._DRAFTS


def test_unrecognized_reply_keeps_pending_action_without_model_reprompt():
    wa = FakeWhatsApp()
    _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    response = _turn("maybe later", wa)
    assert "Say yes, confirm, or cancel" in response
    assert "wa-regression" in brain._DRAFTS
    assert not wa.sends


def test_no_pending_yes_does_not_execute_anything(monkeypatch):
    wa = FakeWhatsApp()
    monkeypatch.setattr(brain, "_instant", lambda *_: "No pending action.")
    response = _turn("Yes", wa)
    assert response == "No pending action."
    assert not wa.sends


def test_changed_recipient_replaces_approved_action_and_requires_fresh_approval():
    wa = FakeWhatsApp(matches=[{"name": "Tamilselvan", "jid": "tamil@s.whatsapp.net"}, {"name": "Arjun", "jid": "arjun@s.whatsapp.net"}])
    _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    _turn("Yes", wa)
    _turn("Open WhatsApp and send Arjun a message saying Hi.", wa)
    assert len(wa.sends) == 1
    assert "arjun@s.whatsapp.net" == brain._DRAFTS["wa-regression"]["jid"]


def test_unavailable_whatsapp_returns_actionable_error():
    result = _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", None)
    assert "not connected" in result


@pytest.mark.parametrize("matches,expected", [([], "couldn’t find"), ([{"name": "Tamilselvan 1", "jid": "1"}, {"name": "Tamilselvan 2", "jid": "2"}], "multiple")])
def test_missing_or_ambiguous_contact_never_sends(matches, expected):
    wa = FakeWhatsApp(matches=matches)
    response = _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    assert expected in response
    assert not wa.sends


def test_execution_failure_is_not_reported_as_success():
    wa = FakeWhatsApp(sent=False)
    _turn("Open WhatsApp and send Tamilselvan a message saying Hi.", wa)
    result = _turn("Confirm", wa)
    assert "can’t report this as sent" in result
    assert "confirmed the message was sent" not in result


def test_current_action_opt_out_does_not_persist_to_future_commands():
    wa = FakeWhatsApp()
    _turn("Open WhatsApp and send Tamilselvan a message saying Hi. Don't ask again.", wa)
    result = _turn("Open WhatsApp and send Tamilselvan a message saying Hello.", wa)
    assert "Say yes, confirm, or cancel" in result
    assert len(wa.sends) == 1
