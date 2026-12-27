import Foundation
import LocalAuthentication

// Une validation par demande. Le service ne fournit que le type de l'action.
let reasons = [
    "browser": "Accorder le contrôle de ce Mac à un navigateur dans Bridget.",
    "open": "Ouvrir le coffre de Bridget sur ce Mac.",
    "remote": "Ouvrir le coffre de ce Mac depuis un navigateur dans Bridget.",
    "share": "Donner accès au coffre de Bridget à une autre fenêtre.",
    "remember": "Autoriser un navigateur à demander l’ouverture du coffre de Bridget."
]
guard CommandLine.arguments.count == 2, let reason = reasons[CommandLine.arguments[1]] else { exit(2) }

let context = LAContext()
context.touchIDAuthenticationAllowableReuseDuration = 0
context.localizedFallbackTitle = ""
let policy: LAPolicy
if #available(macOS 15, *) {
    policy = .deviceOwnerAuthenticationWithBiometricsOrCompanion
} else {
    policy = .deviceOwnerAuthenticationWithBiometrics
}
guard context.canEvaluatePolicy(policy, error: nil) else { exit(1) }
context.evaluatePolicy(policy, localizedReason: reason) { success, _ in
    if success { print("confirmed") }
    exit(success ? 0 : 1)
}
dispatchMain()
