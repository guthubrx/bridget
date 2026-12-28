"""Contrôler la réussite de chaque essai requis sans interpréter le journal."""

import argparse
from collections import Counter
import sys
import unittest


class ResultatSuivi(unittest.TextTestResult):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.succes = Counter()

    def addSuccess(self, test):
        super().addSuccess(test)
        self.succes[test.id()] += 1


def verifier(suite, requis, sortie):
    bilan = unittest.TextTestRunner(
        stream=sortie, verbosity=2, resultclass=ResultatSuivi
    ).run(suite)
    manquants = [nom for nom in requis if bilan.succes[nom] != 1]
    for nom in manquants:
        print(f"Contrôle manquant, ignoré ou répété : {nom}", file=sortie)
    return bilan.wasSuccessful() and not manquants


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("tests", nargs="+")
    parser.add_argument("--required", nargs="+", required=True)
    args = parser.parse_args()
    suite = unittest.defaultTestLoader.loadTestsFromNames(args.tests)
    sys.exit(0 if verifier(suite, args.required, sys.stderr) else 1)
