import sys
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


if __name__ == "__main__":
    unittest.main()
