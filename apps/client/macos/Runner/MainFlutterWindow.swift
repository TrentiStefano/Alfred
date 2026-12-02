import Cocoa
import FlutterMacOS

class MainFlutterWindow: NSWindow {
  // Match DesktopTitleBar and leave the traffic lights and its button interactive.
  private let alfredTitleBarHeight: CGFloat = 40
  private let alfredTitleBarLeadingControlsWidth: CGFloat = 120

  override func awakeFromNib() {
    let flutterViewController = FlutterViewController()
    let windowFrame = self.frame
    self.contentViewController = flutterViewController
    self.setFrame(windowFrame, display: true)
    styleMask.insert(.fullSizeContentView)
    titlebarAppearsTransparent = true
    titleVisibility = .hidden

    RegisterGeneratedPlugins(registry: flutterViewController)

    super.awakeFromNib()
  }

  override func sendEvent(_ event: NSEvent) {
    if event.type == .leftMouseDown, !styleMask.contains(.fullScreen),
       let view = contentView {
      let point = view.convert(event.locationInWindow, from: nil)
      let fromTop = view.isFlipped ? point.y : view.bounds.height - point.y
      if point.x >= alfredTitleBarLeadingControlsWidth &&
          fromTop >= 0 && fromTop < alfredTitleBarHeight {
        if event.clickCount == 2 {
          performZoom(nil)
        } else {
          performDrag(with: event)
        }
        return
      }
    }
    super.sendEvent(event)
  }
}
