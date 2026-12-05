import UIKit

@main
final class AppDelegate: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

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
