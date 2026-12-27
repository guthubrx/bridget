import AppKit
import LocalAuthentication

let reasons = [
    "browser": "Accorder le contrôle de ce Mac à un navigateur.",
    "open": "Ouvrir le coffre de Bridget.",
    "remote": "Ouvrir le coffre depuis un navigateur déjà autorisé.",
    "share": "Partager le coffre avec une autre fenêtre.",
    "remember": "Autoriser un navigateur à demander l’ouverture du coffre."
]
guard CommandLine.arguments.count == 2, let action = reasons[CommandLine.arguments[1]] else { exit(2) }

// La preuve reste dans ce processus, lié au service par deux tubes privés.
// Aucune notification, même falsifiée, ne peut accorder la validation.
let workspace = NSWorkspace.shared.notificationCenter
for event in [NSWorkspace.sessionDidResignActiveNotification, NSWorkspace.willSleepNotification,
              NSWorkspace.screensDidSleepNotification, NSWorkspace.willPowerOffNotification] {
    workspace.addObserver(forName: event, object: nil, queue: nil) { _ in exit(0) }
}
DistributedNotificationCenter.default().addObserver(
    forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: nil
) { _ in exit(0) }

@Sendable func activeSession() -> Bool {
    guard let state = CGSessionCopyCurrentDictionary() as? [String: Any],
          state[kCGSessionOnConsoleKey] as? Bool == true,
          state[kCGSessionUserIDKey] as? Int == Int(getuid()) else { return false }
    return state["CGSSessionScreenIsLocked"] as? Bool != true
}
func confirm() {
    guard activeSession() else { exit(1) }
    FileHandle.standardOutput.write(Data("confirmed\n".utf8))
}
let context = LAContext()
context.touchIDAuthenticationAllowableReuseDuration = 0
let policy = LAPolicy.deviceOwnerAuthentication
guard activeSession(), context.canEvaluatePolicy(policy, error: nil) else { exit(1) }
let reason = action + " Cette validation couvre le coffre et les autorisations Web de Bridget jusqu’au verrouillage du Mac."
var validated = false
let input = DispatchSource.makeReadSource(fileDescriptor: STDIN_FILENO, queue: .main)
input.setEventHandler {
    let data = FileHandle.standardInput.availableData
    if data.isEmpty { exit(0) }
    guard validated, data == Data("check\n".utf8) else { exit(1) }
    confirm()
}
input.resume()
context.evaluatePolicy(policy, localizedReason: reason) { success, _ in
    DispatchQueue.main.async {
        guard success else { exit(1) }
        validated = true
        confirm()
    }
}
RunLoop.main.run()
