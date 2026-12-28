"""Le journal peut être interrompu par un avertissement de Python."""

from io import StringIO
import unittest

from scripts.tests.suivi_remise import verifier


class SuiviRemiseTests(unittest.TestCase):
    def test_succes_avec_avertissement_et_refus_des_faux_positifs(self):
        sortie = StringIO()

        class Cas(unittest.TestCase):
            def test_exemple(self):
                print("ResourceWarning: message intercalé", file=sortie)

            def test_ignore(self):
                self.skipTest("non exécuté")

            def test_erreur(self):
                self.fail("autre essai en échec")

        def controle(*noms, requis="test_exemple"):
            suite = unittest.TestSuite(Cas(nom) for nom in noms)
            return verifier(suite, [Cas(requis).id()], sortie)

        self.assertTrue(controle("test_exemple"))
        self.assertIn("ResourceWarning: message intercalé", sortie.getvalue())
        self.assertFalse(controle())
        self.assertFalse(controle("test_ignore", requis="test_ignore"))
        self.assertFalse(controle("test_exemple", "test_exemple"))
        self.assertFalse(controle("test_exemple", "test_erreur"))
