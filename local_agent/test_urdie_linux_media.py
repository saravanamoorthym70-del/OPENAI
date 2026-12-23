import unittest
from urdie_linux_media import (
    LocalInputInterruptMonitor,
    MonitorGeometry,
    YdotoolInputProvider,
    build_gstreamer_opus_audio_argv,
    build_gstreamer_video_argv,
    normalized_to_display,
    urdie_environment_probe,
)


class TestUrdieLinuxMedia(unittest.TestCase):
    def test_normalized_to_display_multi_monitor_and_rotation(self):
        m1 = MonitorGeometry(monitor_id="m1", name="Primary", x=0, y=0, width=1920, height=1080, scale=1.5, rotation=0)
        res = normalized_to_display(500, 500, m1)
        self.assertEqual(res["logical_x"], 960)
        self.assertEqual(res["logical_y"], 540)
        self.assertEqual(res["physical_x"], 1440)
        self.assertEqual(res["physical_y"], 810)

        m2 = MonitorGeometry(monitor_id="m2", name="Rotated", x=1920, y=0, width=1080, height=1920, scale=1.0, rotation=90)
        res2 = normalized_to_display(200, 300, m2)
        self.assertTrue(1920 <= res2["logical_x"] < 3000)

        with self.assertRaises(ValueError):
            normalized_to_display(1200, 100, m1)

    def test_gstreamer_pipeline_builders_are_safe_argv(self):
        v_sw = build_gstreamer_video_argv(42, preferred_codec="H264", use_vaapi_h264=False, fps=15)
        self.assertIn("pipewiresrc", v_sw)
        self.assertIn("x264enc", v_sw)
        v_hw = build_gstreamer_video_argv(42, preferred_codec="H264", use_vaapi_h264=True)
        self.assertIn("vaapih264enc", v_hw)
        v_vp9 = build_gstreamer_video_argv(42, preferred_codec="VP9")
        self.assertIn("vp9enc", v_vp9)
        a = build_gstreamer_opus_audio_argv()
        self.assertIn("opusenc", a)

    def test_ydotool_provider_dry_run_and_allowlist(self):
        p = YdotoolInputProvider(dry_run=True)
        clk = p.click(500, 500, "left")
        self.assertTrue(clk["ok"])
        self.assertTrue(clk["dry_run"])

        bad_key = p.press_key("not-a-keycode")
        self.assertFalse(bad_key["ok"])

        good_app = p.launch_application("firefox")
        self.assertTrue(good_app["ok"])

        bad_app = p.launch_application("curl http://evil")
        self.assertFalse(bad_app["ok"])

    def test_interrupt_monitor_distinguishes_synthetic_grace_window(self):
        events = []
        mon = LocalInputInterruptMonitor(lambda origin, conf: events.append((origin, conf)), synthetic_grace_sec=0.3)
        mon.mark_synthetic_input(10.0)
        self.assertFalse(mon.process_input_event("mouse_move", ts=10.1, is_hardware_device=False))
        self.assertTrue(mon.process_input_event("mouse_move", ts=10.5, is_hardware_device=False))
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0][1], "heuristic")

    def test_environment_probe_is_truthful(self):
        probe = urdie_environment_probe()
        self.assertIn(probe["session_type"], ("wayland", "x11", "headless"))
        self.assertFalse(probe["capabilities"]["native_overlay_exclusion"])


if __name__ == "__main__":
    unittest.main()
