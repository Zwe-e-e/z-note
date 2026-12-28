import UIKit
import Security

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?
    private var legacyConnectionCleared = false

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        let window = UIWindow(frame: UIScreen.main.bounds)
        window.rootViewController = ZNoteViewController()
        self.window = window
        window.makeKeyAndVisible()
        return true
    }

    func applicationDidBecomeActive(_ application: UIApplication) {
        (window?.rootViewController as? ZNoteViewController)?.setForeground(true)
        clearLegacyConnection()
    }

    /// Remove only the retired provider's local credentials and configuration.
    /// If the Keychain is locked, retry on the next activation. Never touch
    /// WebKit data, the Google credentials or the user's cloud files.
    private func clearLegacyConnection() {
        guard !legacyConnectionCleared else { return }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "io.github.zweeee.znote.ios.onedrive",
            kSecAttrAccount as String: "account-v1",
            kSecAttrSynchronizable as String: false
        ]
        let status = SecItemDelete(query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { return }
        UserDefaults.standard.removeObject(forKey: "ZNote.OneDrive.clientID")
        UserDefaults.standard.removeObject(forKey: "ZNote.OneDrive.installationID")
        legacyConnectionCleared = true
    }

    func applicationWillResignActive(_ application: UIApplication) {
        (window?.rootViewController as? ZNoteViewController)?.setForeground(false)
    }

    func applicationDidEnterBackground(_ application: UIApplication) {
        (window?.rootViewController as? ZNoteViewController)?.checkpoint()
    }

    func applicationWillTerminate(_ application: UIApplication) {
        (window?.rootViewController as? ZNoteViewController)?.close()
    }
}
