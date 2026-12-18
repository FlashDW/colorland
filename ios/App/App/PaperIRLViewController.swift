import UIKit
import Capacitor

/// The app's screen: Capacitor's, with the app's own plugin added (the npm ones register themselves).
class PaperIRLViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        bridge?.registerPluginInstance(BackgroundTripPlugin())
    }
}
