import Multiply
import SwiftUI

@main
struct MultiplyApp: App {
    var body: some Scene { WindowGroup { Text("6 x 7 = \(multiply(6, 7))").padding() } }
}
