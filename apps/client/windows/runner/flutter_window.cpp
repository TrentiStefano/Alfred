#include "flutter_window.h"

#include <optional>

#include "flutter/generated_plugin_registrant.h"

FlutterWindow::FlutterWindow(const flutter::DartProject& project)
    : project_(project) {}

FlutterWindow::~FlutterWindow() {}

bool FlutterWindow::OnCreate() {
  if (!Win32Window::OnCreate()) {
    return false;
  }

  RECT frame = GetClientArea();

  // The size here must match the window dimensions to avoid unnecessary surface
  // creation / destruction in the startup path.
  flutter_controller_ = std::make_unique<flutter::FlutterViewController>(
      frame.right - frame.left, frame.bottom - frame.top, project_);
  // Ensure that basic setup of the controller was successful.
  if (!flutter_controller_->engine() || !flutter_controller_->view()) {
    return false;
  }
  RegisterPlugins(flutter_controller_->engine());
  title_bar_channel_ =
      std::make_unique<flutter::MethodChannel<flutter::EncodableValue>>(
          flutter_controller_->engine()->messenger(), "alfred/title_bar",
          &flutter::StandardMethodCodec::GetInstance());
  title_bar_channel_->SetMethodCallHandler(
      [this](const auto& call, auto result) {
        if (call.method_name() == "windowCommand") {
          const auto* command = std::get_if<std::string>(call.arguments());
          if (command) {
            if (*command == "minimize") {
              PostMessage(GetHandle(), WM_SYSCOMMAND, SC_MINIMIZE, 0);
            } else if (*command == "maximize") {
              PostMessage(GetHandle(), WM_SYSCOMMAND,
                          IsZoomed(GetHandle()) ? SC_RESTORE : SC_MAXIMIZE, 0);
            } else if (*command == "close") {
              PostMessage(GetHandle(), WM_CLOSE, 0, 0);
            }
          }
          result->Success();
          return;
        }
        if (call.method_name() != "configure") {
          result->NotImplemented();
          return;
        }
        const auto* settings =
            std::get_if<flutter::EncodableMap>(call.arguments());
        if (settings) {
          const auto entry = settings->find(flutter::EncodableValue("dark"));
          if (entry != settings->end()) {
            if (const auto* dark = std::get_if<bool>(&entry->second)) {
              SetDarkTitleBar(*dark);
            }
          }
        }
        result->Success();
      });
  SetChildContent(flutter_controller_->view()->GetNativeWindow());

  flutter_controller_->engine()->SetNextFrameCallback([&]() {
    this->Show();
  });

  // Flutter can complete the first frame before the "show window" callback is
  // registered. The following call ensures a frame is pending to ensure the
  // window is shown. It is a no-op if the first frame hasn't completed yet.
  flutter_controller_->ForceRedraw();

  return true;
}

void FlutterWindow::OnDestroy() {
  title_bar_channel_.reset();
  if (flutter_controller_) {
    flutter_controller_ = nullptr;
  }

  Win32Window::OnDestroy();
}

LRESULT
FlutterWindow::MessageHandler(HWND hwnd, UINT const message,
                              WPARAM const wparam,
                              LPARAM const lparam) noexcept {
  if (message == WM_NCMOUSEMOVE) {
    std::string hovered;
    if (wparam == HTMINBUTTON) hovered = "minimize";
    if (wparam == HTMAXBUTTON) hovered = "maximize";
    if (wparam == HTCLOSE) hovered = "close";
    if (hovered != hovered_caption_) {
      hovered_caption_ = std::move(hovered);
      TRACKMOUSEEVENT tracking{sizeof(TRACKMOUSEEVENT), TME_NONCLIENT | TME_LEAVE,
                               hwnd, 0};
      TrackMouseEvent(&tracking);
      SendCaptionState();
    }
  } else if (message == WM_NCMOUSELEAVE && !hovered_caption_.empty()) {
    hovered_caption_.clear();
    SendCaptionState();
  } else if (message == WM_SIZE) {
    const bool maximized = IsZoomed(hwnd) != FALSE;
    if (maximized != caption_maximized_) {
      caption_maximized_ = maximized;
      SendCaptionState();
    }
  }
  // Give Flutter, including plugins, an opportunity to handle window messages.
  if (flutter_controller_) {
    std::optional<LRESULT> result =
        flutter_controller_->HandleTopLevelWindowProc(hwnd, message, wparam,
                                                      lparam);
    if (result) {
      return *result;
    }
  }

  switch (message) {
    case WM_FONTCHANGE:
      flutter_controller_->engine()->ReloadSystemFonts();
      break;
  }

  return Win32Window::MessageHandler(hwnd, message, wparam, lparam);
}

void FlutterWindow::SendCaptionState() {
  if (!title_bar_channel_) return;
  flutter::EncodableMap state{
      {flutter::EncodableValue("maximized"), flutter::EncodableValue(caption_maximized_)},
      {flutter::EncodableValue("hovered"), flutter::EncodableValue(hovered_caption_)},
  };
  title_bar_channel_->InvokeMethod(
      "captionState", std::make_unique<flutter::EncodableValue>(state));
}
