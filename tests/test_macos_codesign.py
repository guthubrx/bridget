import plistlib
import subprocess
import sys
import tempfile
from pathlib import Path
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
import macos_codesign as mc


SAMPLE_IDENTITIES = """
  1) 78A75E8032F190A20072EB91CC2919AAC344EF78 "roadied-cert"
  2) AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA "bridget-cert"
     2 valid identities found
"""


class TestMacosCodesign(unittest.TestCase):
    def test_parse_identities_and_priority(self):
        avail = mc.parse_available_identities(SAMPLE_IDENTITIES)
        self.assertEqual(len(avail), 2)
        sha, name = mc.resolve_codesign_identity(
            env_identity=None, previous_sig=None, available=avail
        )
        self.assertEqual(name, "bridget-cert")
        self.assertEqual(sha, "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA")

    def test_falls_back_to_roadied_cert_when_bridget_cert_absent(self):
        avail = mc.parse_available_identities(
            '  1) 78A75E8032F190A20072EB91CC2919AAC344EF78 "roadied-cert"\n'
        )
        sha, name = mc.resolve_codesign_identity(
            env_identity=None, previous_sig=None, available=avail
        )
        self.assertEqual(name, "roadied-cert")
        self.assertEqual(sha, "78A75E8032F190A20072EB91CC2919AAC344EF78")

    def test_preserves_previous_signature_fingerprint_for_continuity(self):
        avail = mc.parse_available_identities(SAMPLE_IDENTITIES)
        prev = mc.parse_signature_info(
            'Identifier=com.bridget.cli\n'
            'Authority=roadied-cert\n'
            'designated => identifier "com.bridget.cli" and certificate leaf = H"78a75e8032f190a20072eb91cc2919aac344ef78"\n'
        )
        sha, name = mc.resolve_codesign_identity(
            env_identity=None, previous_sig=prev, available=avail
        )
        self.assertEqual(name, "roadied-cert")
        self.assertEqual(sha, "78A75E8032F190A20072EB91CC2919AAC344EF78")

    def test_explicit_env_identity_missing_fails_loudly(self):
        avail = mc.parse_available_identities(SAMPLE_IDENTITIES)
        with self.assertRaises(RuntimeError):
            mc.resolve_codesign_identity(
                env_identity="nonexistent-cert", previous_sig=None, available=avail
            )

    def test_adhoc_fallback_when_no_cert_in_keychain(self):
        sha, name = mc.resolve_codesign_identity(
            env_identity=None, previous_sig=None, available=[]
        )
        self.assertIsNone(sha)
        self.assertEqual(name, "ad-hoc")

    def test_bundle_refuses_adhoc_when_stable_identity_required(self):
        if sys.platform != "darwin":
            self.skipTest("macOS uniquement")
        orig = mc.list_keychain_identities
        mc.list_keychain_identities = lambda: []
        try:
            with tempfile.TemporaryDirectory(prefix="bridget-app-test-") as tmp:
                tmp_dir = Path(tmp)
                copied = tmp_dir / "bridget"
                copied.write_bytes(Path("/bin/echo").read_bytes())
                with self.assertRaisesRegex(RuntimeError, "autorisations"):
                    mc.build_and_sign_macos_app_bundle(
                        copied,
                        tmp_dir / "Bridget.app",
                        build_name="999-unit-test",
                        installed_link=tmp_dir / "absent-link",
                        installed_app=tmp_dir / "absent.app",
                        quiet=True,
                        require_stable_identity=True,
                    )
        finally:
            mc.list_keychain_identities = orig

    def test_render_app_info_plist_contains_bundle_identity_and_lsuielement(self):
        raw = mc.render_app_info_plist(build_name="516-test-app", short_version="1.2.3")
        parsed = plistlib.loads(raw)
        self.assertEqual(parsed["CFBundleIdentifier"], "com.bridget.cli")
        self.assertEqual(parsed["CFBundleExecutable"], "bridget")
        self.assertEqual(parsed["CFBundleName"], "Bridget")
        self.assertEqual(parsed["CFBundlePackageType"], "APPL")
        self.assertEqual(parsed["CFBundleShortVersionString"], "1.2.3")
        self.assertEqual(parsed["CFBundleVersion"], "516-test-app")
        self.assertEqual(parsed["BridgetBuildName"], "516-test-app")
        self.assertTrue(parsed["LSUIElement"])

    def test_build_and_sign_macos_app_bundle_real_macho(self):
        if sys.platform != "darwin":
            self.skipTest("macOS uniquement")
        src_bin = Path("/bin/echo")
        if not src_bin.is_file():
            self.skipTest("/bin/echo absent")
        with tempfile.TemporaryDirectory(prefix="bridget-app-test-") as tmp:
            tmp_dir = Path(tmp)
            copied = tmp_dir / "bridget"
            copied.write_bytes(src_bin.read_bytes())
            app_bundle = tmp_dir / "Bridget.app"
            res = mc.build_and_sign_macos_app_bundle(
                copied,
                app_bundle,
                build_name="516-unit-test",
                quiet=True,
            )
            self.assertTrue(res["signed"])
            self.assertEqual(res["identifier"], "com.bridget.cli")
            self.assertTrue((app_bundle / "Contents" / "MacOS" / "bridget").is_file())
            self.assertTrue((app_bundle / "Contents" / "Info.plist").is_file())
            self.assertTrue((app_bundle / "Contents" / "_CodeSignature" / "CodeResources").is_file())
            disp = subprocess.run(
                ["codesign", "--display", "--verbose=4", str(app_bundle)],
                capture_output=True,
                text=True,
                check=False,
            )
            out = f"{disp.stdout}\n{disp.stderr}"
            self.assertEqual(disp.returncode, 0, out)
            self.assertIn("Format=app bundle", out)
            self.assertIn("Identifier=com.bridget.cli", out)
            self.assertIn("Info.plist entries=", out)


if __name__ == "__main__":
    unittest.main()
