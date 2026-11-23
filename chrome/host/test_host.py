#!/usr/bin/env python3
"""Unit tests for the pure parts of tubebeam_host.py (no adb, no network)."""
import io
import os
import sys
import tempfile
import unittest

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import tubebeam_host as h  # noqa: E402

URL = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=43'


class CommandTests(unittest.TestCase):
    def test_wake_and_package(self):
        self.assertEqual(
            h.build_command(URL, 'org.smarttube.stable', True),
            "input keyevent KEYCODE_WAKEUP; am start -a android.intent.action.VIEW -d '%s' -p org.smarttube.stable" % URL)

    def test_enqueue_before_package(self):
        self.assertEqual(
            h.build_command(URL, 'org.smarttube.stable', False, enqueue=True),
            "am start -a android.intent.action.VIEW -d '%s' --ez add_to_queue true -p org.smarttube.stable" % URL)

    def test_no_package(self):
        self.assertEqual(h.build_command(URL, None, False), "am start -a android.intent.action.VIEW -d '%s'" % URL)

    def test_shell_quote(self):
        self.assertEqual(h.shell_quote("a'b"), "'a'\\''b'")

    def test_failure_detection(self):
        self.assertTrue(h.looks_like_failure('Error: Activity not started, unable to resolve Intent'))
        self.assertTrue(h.looks_like_failure('java.lang.SecurityException: x'))
        self.assertFalse(h.looks_like_failure('Starting: Intent { act=android.intent.action.VIEW }'))

    def test_url_validation(self):
        self.assertTrue(h.valid_url('https://www.youtube.com/watch?v=dQw4w9WgXcQ'))
        self.assertTrue(h.valid_url('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42&list=PLabc_123'))
        self.assertFalse(h.valid_url('https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=42;reboot'))
        self.assertFalse(h.valid_url("https://www.youtube.com/watch?v=dQw4w9WgXcQ'"))
        self.assertFalse(h.valid_url('https://youtu.be/dQw4w9WgXcQ'))
        self.assertFalse(h.valid_url(''))
        self.assertFalse(h.valid_url(None))


class TargetTests(unittest.TestCase):
    def test_preference(self):
        out = 'package:com.google.android.youtube.tv\npackage:com.teamsmart.videomanager.tv\npackage:com.liskovsoft.smarttubetv.beta\npackage:com.android.settings'
        self.assertEqual(h.pick_from(out), 'com.liskovsoft.smarttubetv.beta')
        self.assertEqual(h.pick_from('package:org.smarttube.stable\npackage:x.y'), 'org.smarttube.stable')
        self.assertEqual(h.pick_from('package:com.google.android.youtube.tv\npackage:x.y'), 'com.google.android.youtube.tv')
        self.assertEqual(h.pick_from('package:org.example.smarttube.custom\npackage:x.y'), 'org.example.smarttube.custom')
        self.assertEqual(h.candidates_from('package:org.aaa.smarttube.fork\npackage:com.google.android.youtube.tv'),
                         ['com.google.android.youtube.tv', 'org.aaa.smarttube.fork'])
        self.assertIsNone(h.pick_from('package:com.android.settings\n'))
        self.assertEqual(h.pick_from('package:org.smarttube.beta\npackage:org.smarttube.stable\npackage:com.google.android.youtube.tv\n'),
                         'org.smarttube.stable')


class IdentityTests(unittest.TestCase):
    def test_serial_preferred(self):
        self.assertEqual(h.parse_identity('18554282033896\nd57b151c567e4f65\n'), 'serial:18554282033896')

    def test_android_id_fallback(self):
        self.assertEqual(h.parse_identity('unknown\nd57b151c567e4f65\n'), 'android_id:d57b151c567e4f65')
        self.assertEqual(h.parse_identity('0000000000000000\nd57b151c567e4f65'), 'android_id:d57b151c567e4f65')

    def test_nothing_usable(self):
        self.assertIsNone(h.parse_identity('unknown\nnull\n'))
        self.assertIsNone(h.parse_identity(''))


class StateTests(unittest.TestCase):
    def test_states(self):
        self.assertEqual(h.classify_state('device\n'), 'device')
        self.assertEqual(h.classify_state("error: device unauthorized.\nThis adb server's $ADB_VENDOR_KEYS is not set"), 'unauthorized')
        self.assertEqual(h.classify_state('error: device offline'), 'offline')
        self.assertEqual(h.classify_state("error: device '1.2.3.4:5555' not found"), 'missing')


class NetworkHelperTests(unittest.TestCase):
    def test_hosts_around_24(self):
        hosts = h.hosts_around('192.168.1.118', 24)
        self.assertEqual(len(hosts), 253)
        self.assertNotIn('192.168.1.118', hosts)
        self.assertIn('192.168.1.1', hosts)
        self.assertIn('192.168.1.254', hosts)
        self.assertNotIn('192.168.1.0', hosts)
        self.assertNotIn('192.168.1.255', hosts)

    def test_hosts_around_clamps_large_networks(self):
        self.assertEqual(len(h.hosts_around('10.0.5.7', 16)), 253)
        self.assertTrue(all(x.startswith('10.0.5.') for x in h.hosts_around('10.0.5.7', 16)))

    def test_hosts_around_small_network(self):
        self.assertEqual(h.hosts_around('192.168.1.5', 30), ['192.168.1.6'])

    def test_fingerprint(self):
        import hashlib
        with tempfile.NamedTemporaryFile('w', suffix='.pub', delete=False) as f:
            f.write('QUFBQQ== user@host\n')  # base64 of "AAAA"
        try:
            expected = ':'.join('%02X' % b for b in hashlib.md5(b'AAAA').digest())
            self.assertEqual(h.key_fingerprint(f.name), expected)
            self.assertRegex(expected, r'^([0-9A-F]{2}:){15}[0-9A-F]{2}$')
        finally:
            os.unlink(f.name)
        self.assertIsNone(h.key_fingerprint('/nonexistent/adbkey.pub'))


class FramingTests(unittest.TestCase):
    def test_roundtrip(self):
        buf = io.BytesIO()
        h.write_message({'cmd': 'ping', 'id': 7}, buf)
        h.write_message({'ok': True, 'text': 'ñ'}, buf)
        buf.seek(0)
        self.assertEqual(h.read_message(buf), {'cmd': 'ping', 'id': 7})
        self.assertEqual(h.read_message(buf), {'ok': True, 'text': 'ñ'})
        self.assertIsNone(h.read_message(buf))

    def test_unknown_command_is_an_answer_not_a_crash(self):
        r = h.handle({'cmd': 'nope', 'id': 1}, lambda m: None)
        self.assertEqual((r['ok'], r['error'], r['id']), (False, 'unknown', 1))
        self.assertIn('durationMs', r)

    def test_send_rejects_bad_url_before_touching_adb(self):
        r = h.handle({'cmd': 'send', 'host': '192.0.2.1', 'url': 'https://evil.example/x'}, lambda m: None)
        self.assertEqual((r['ok'], r['error']), (False, 'bad_url'))


if __name__ == '__main__':
    unittest.main(verbosity=1)
