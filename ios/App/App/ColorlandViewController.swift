import UIKit
import Capacitor

/// The app's screen: Capacitor's, with the app's own plugin added (the npm ones register themselves).
class ColorlandViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(BackgroundTripPlugin())
    }
}
