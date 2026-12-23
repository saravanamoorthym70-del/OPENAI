import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseVoiceApprovalDecision } from "./voiceCommandRouter.ts";
import { createCompanionRuntime } from "./companionRouter.ts";
import {
  DEFAULT_OVERLAY_DURATION_MS,
  MAX_OVERLAY_ANNOTATIONS,
  MAX_OVERLAY_LABEL_LENGTH,
  controlsPercentToOverlayAnnotations,
  normalizeOverlayAnnotation,
  normalizeOverlayAnnotations,
} from "../frontend/src/lib/overlayAnnotations.ts";

process.env.ULTRON_DISABLE_PERSISTED_PAIRING = "1";

describe("Phase 3 — EN/Tamil/Tanglish voice approval parser", () => {
  it("parses English approvals accurately", () => {
    for (const phrase of [
      "yes",
      "yeah",
      "ok",
      "okay",
      "yes confirm",
      "Confirm",
      "approve please",
      "proceed now",
      "ok confirm",
      "okay proceed ultron",
      "go ahead sir",
      "do it",
      "hey ultron, yes confirm!",
    ]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "approve", `Expected approve for: ${phrase}`);
    }
  });

  it("parses English rejections accurately and prioritizes reject over approve keywords", () => {
    for (const phrase of [
      "no",
      "nope",
      "cancel",
      "cancel it",
      "abort action",
      "deny",
      "reject",
      "stop",
      "don't approve",
      "do not proceed",
      "no confirm",
      "never mind ultron",
    ]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "reject", `Expected reject for: ${phrase}`);
    }
  });

  it("parses Tanglish approvals and rejections", () => {
    for (const phrase of ["aamam", "aama", "seri", "seri pannu", "ok pannu", "confirm pannunga", "aamam confirm"]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "approve", `Expected approve for Tanglish: ${phrase}`);
    }
    for (const phrase of ["venda", "vendam", "venam", "illai", "illa", "cancel pannu", "rattu", "stop pannu"]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "reject", `Expected reject for Tanglish: ${phrase}`);
    }
  });

  it("parses Tamil script approvals and rejections", () => {
    for (const phrase of ["ஆம்", "ஆமாம்", "சரி", "உறுதி செய்", "சம்மதம்", "தொடர்"]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "approve", `Expected approve for Tamil: ${phrase}`);
    }
    for (const phrase of ["வேண்டாம்", "வேண்டா", "இல்லை", "ரத்து", "ரத்து செய்", "நிறுத்து"]) {
      assert.equal(parseVoiceApprovalDecision(phrase), "reject", `Expected reject for Tamil: ${phrase}`);
    }
  });

  it("returns null for non-decision or multi-clause commands", () => {
    for (const phrase of [
      "",
      "   ",
      "open firefox",
      "yes open chrome",
      "what is the weather today",
      "delete my report file",
      "ok tell me a joke about confirmation",
      "x".repeat(90),
    ]) {
      assert.equal(parseVoiceApprovalDecision(phrase), null, `Expected null for: ${phrase}`);
    }
  });

  it("resolves pending approvals hands-free via companionRuntime.resolvePendingApprovalByVoice", async () => {
    let gen = 1;
    const runtime = createCompanionRuntime({
      getInterruptGeneration: () => gen,
      bumpInterruptGeneration: () => ++gen,
      recordUltronAction: () => {},
    });

    // No pending approval -> unmatched even for "yes confirm"
    const empty = await runtime.resolvePendingApprovalByVoice("yes confirm");
    assert.equal(empty.matched, false);

    // Queue a high-risk delete_file action requiring approval
    const queued = await runtime.executeVoiceDesktopCommand("delete file /tmp/nonexistent-phase3-test.txt");
    assert.equal(queued.finalStage, "permission_required");
    assert.ok(queued.approvalId);

    // Reject with Tanglish "venda"
    const rejected = await runtime.resolvePendingApprovalByVoice("venda");
    assert.equal(rejected.matched, true);
    assert.equal(rejected.decision, "reject");
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.executed, false);
    assert.match(rejected.reply || "", /Cancel pannitten/i);

    // Queue another approval and confirm with "yes confirm"
    const queued2 = await runtime.executeVoiceDesktopCommand("delete file /tmp/nonexistent-phase3-test-2.txt");
    assert.equal(queued2.finalStage, "permission_required");
    const approved = await runtime.resolvePendingApprovalByVoice("yes confirm");
    assert.equal(approved.matched, true);
    assert.equal(approved.decision, "approve");
    assert.equal(approved.executed, false);
    assert.equal(approved.status, "requires_local_agent");
    assert.match(approved.reply || "", /Confirmed/i);

    // Subsequent "yes confirm" should no longer match
    const after = await runtime.resolvePendingApprovalByVoice("yes confirm");
    assert.equal(after.matched, false);
  });

  it("confirms and executes pending proposed YouTube action via 'yes' / 'ok' / 'aamam'", async () => {
    const prevDisable = process.env.ULTRON_DISABLE_PERSISTED_PAIRING;
    const prevUrl = process.env.ULTRON_AGENT_URL;
    process.env.ULTRON_DISABLE_PERSISTED_PAIRING = "1";
    delete process.env.ULTRON_AGENT_URL;
    try {
      let gen = 1;
      const runtime = createCompanionRuntime({
        getInterruptGeneration: () => gen,
        bumpInterruptGeneration: () => ++gen,
        recordUltronAction: () => {},
      });

      const convId = "yt-confirm-test";
      for (const confirmPhrase of ["yes", "ok", "aamam"]) {
        runtime.setPendingProposedAction(convId, {
          tool: "open_url",
          args: {
            url: "https://www.youtube.com/results?search_query=tamil+song",
            query: "tamil song",
            service: "youtube",
          },
          intentSummary: 'Play "tamil song" on YouTube',
          requiresConfirmation: false,
          riskTier: "auto",
          riskCategory: "navigate",
        });

        const resolved = await runtime.resolvePendingApprovalByVoice(confirmPhrase, undefined, {
          conversationId: convId,
        });
        assert.equal(resolved.matched, true, `Expected matched for "${confirmPhrase}"`);
        assert.equal(resolved.decision, "approve");
        assert.equal(resolved.tool, "open_url");
        assert.equal(resolved.status, "local_agent_disconnected");
        assert.match(resolved.reply || "", /youtube\.com\/results\?search_query=tamil\+song/);
        assert.equal(runtime.getPendingProposedAction(convId), null);
      }

      // Fallback extraction directly from previousAssistantMessage also works when store is empty
      const resolvedFromHistory = await runtime.resolvePendingApprovalByVoice("yeah", undefined, {
        conversationId: "fresh-conv",
        previousAssistantMessage: "Would you like me to open your default browser to YouTube and search for 'aeroplane from scene'?",
      });
      assert.equal(resolvedFromHistory.matched, true);
      assert.equal(resolvedFromHistory.decision, "approve");
      assert.equal(resolvedFromHistory.tool, "open_url");
      assert.match(String(resolvedFromHistory.args?.url || ""), /aeroplane%20from%20scene/);
    } finally {
      if (prevDisable === undefined) delete process.env.ULTRON_DISABLE_PERSISTED_PAIRING;
      else process.env.ULTRON_DISABLE_PERSISTED_PAIRING = prevDisable;
      if (prevUrl === undefined) delete process.env.ULTRON_AGENT_URL;
      else process.env.ULTRON_AGENT_URL = prevUrl;
    }
  });
});

describe("Phase 4 — Normalized overlay annotation validation", () => {
  it("accepts valid normalized 0..1 annotations and applies defaults", () => {
    const ann = normalizeOverlayAnnotation(
      { x: 0.25, y: 0.3, w: 0.15, h: 0.1, kind: "arrow", label: "  Submit\nbutton  " },
      { now: 1000, index: 2 },
    );
    assert.ok(ann);
    assert.equal(ann.id, "ov-1000-2");
    assert.equal(ann.x, 0.25);
    assert.equal(ann.y, 0.3);
    assert.equal(ann.w, 0.15);
    assert.equal(ann.h, 0.1);
    assert.equal(ann.kind, "arrow");
    assert.equal(ann.label, "Submit button");
    assert.equal(ann.durationMs, DEFAULT_OVERLAY_DURATION_MS);
    assert.equal(ann.color, "#34e1a1");
  });

  it("rejects out-of-range, negative, zero-sized, NaN, and non-object inputs", () => {
    const badInputs: unknown[] = [
      null,
      undefined,
      "string",
      { x: -0.01, y: 0.5 },
      { x: 1.01, y: 0.5 },
      { x: 0.5, y: -0.1 },
      { x: 0.5, y: 1.2 },
      { x: Number.NaN, y: 0.5 },
      { x: 0.5, y: Number.POSITIVE_INFINITY },
      { x: 0.2, y: 0.2, w: 0, h: 0.1 },
      { x: 0.2, y: 0.2, w: -0.1, h: 0.1 },
      { x: 0.2, y: 0.2, w: 1.2, h: 0.1 },
      { x: 0.2, y: 0.2, w: 0.1, h: Number.NaN },
      { x: 1.0, y: 0.5, w: 0.1, h: 0.1 },
    ];
    for (const bad of badInputs) {
      assert.equal(normalizeOverlayAnnotation(bad), null, `Expected null for ${JSON.stringify(bad)}`);
    }
  });

  it("clamps edge extents, sanitizes labels/colors/kinds, and caps list length", () => {
    const edge = normalizeOverlayAnnotation({
      x: 0.96,
      y: 0.95,
      w: 0.2,
      h: 0.2,
      kind: "polygon",
      color: "javascript:alert(1)",
      label: "A".repeat(120),
      durationMs: 250,
    });
    assert.ok(edge);
    assert.ok(Math.abs(edge.w - 0.04) < 1e-9);
    assert.ok(Math.abs(edge.h - 0.05) < 1e-9);
    assert.equal(edge.kind, "circle");
    assert.equal(edge.color, "#34e1a1");
    assert.equal(edge.label.length, MAX_OVERLAY_LABEL_LENGTH);
    assert.equal(edge.durationMs, 1000);

    const many = Array.from({ length: MAX_OVERLAY_ANNOTATIONS + 5 }, (_, i) => ({
      x: 0.1,
      y: 0.1,
      w: 0.05,
      h: 0.05,
      label: `item-${i}`,
    }));
    const res = normalizeOverlayAnnotations([...many, { x: -1, y: 0 }]);
    assert.equal(res.annotations.length, MAX_OVERLAY_ANNOTATIONS);
    assert.equal(res.rejected, 6);
  });

  it("converts Gemini 0..100 percentage controls into normalized 0..1 annotations", () => {
    const out = controlsPercentToOverlayAnnotations(
      [
        { label: "Run Button", x: 50, y: 25 },
        { label: "Terminal", x: 10, y: 80 },
        { label: "Invalid", x: 150, y: 50 },
        { label: "No Coords" },
      ],
      { now: 5000, durationMs: 6000 },
    );
    assert.equal(out.length, 2);
    assert.equal(out[0].kind, "circle");
    assert.equal(out[0].label, "Run Button");
    assert.ok(out[0].x >= 0 && out[0].x + out[0].w <= 1);
    assert.ok(out[0].y >= 0 && out[0].y + out[0].h <= 1);
    assert.equal(out[1].kind, "box");
    assert.equal(out[1].label, "Terminal");
  });
});
