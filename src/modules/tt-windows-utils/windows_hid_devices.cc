#include <napi.h>

#include <windows.h>
#include <dbt.h>

#include <thread>

namespace {

// {4d1e55b2-f16f-11cf-88cb-001111000030}
const GUID kHidInterfaceGuid = {
  0x4d1e55b2, 0xf16f, 0x11cf,
  { 0x88, 0xcb, 0x00, 0x11, 0x11, 0x00, 0x00, 0x30 }
};

const wchar_t kWindowClassName[] = L"TwinkleTrayHidDeviceWatch";
const wchar_t kWindowTitle[] = L"TwinkleTray HID device watch";

struct HidWatchState {
  HANDLE readyEvent = nullptr;
  HWND hwnd = nullptr;
  HDEVNOTIFY notification = nullptr;
  DWORD threadId = 0;
  std::thread thread;
  Napi::ThreadSafeFunction* callback = nullptr;
};

HidWatchState* activeWatch = nullptr;

// Device interface notifications are delivered to a hidden message-only
// window on this thread. The separate thread gives the addon its own message
// queue, so it works in plain Node as well as in Electron's main process.
void WatchThread(HidWatchState* state) {
  HINSTANCE instance = GetModuleHandleW(nullptr);

  WNDCLASSEXW windowClass = {};
  windowClass.cbSize = sizeof(windowClass);
  windowClass.lpfnWndProc = [](HWND hwnd, UINT message, WPARAM wParam, LPARAM lParam) -> LRESULT {
    switch (message) {
      case WM_DEVICECHANGE:
        // RegisterDeviceNotification delivers interface arrival/removal. A
        // devnode change is included as a cheap catch-all for drivers that
        // only broadcast the generic notification. The JS side debounces and
        // re-enumerates, because one composite device can emit several events.
        if (wParam == DBT_DEVICEARRIVAL ||
            wParam == DBT_DEVICEREMOVECOMPLETE ||
            wParam == DBT_DEVNODES_CHANGED) {
          if (activeWatch && activeWatch->callback) {
            activeWatch->callback->NonBlockingCall();
          }
        }
        return TRUE;

      case WM_CLOSE:
        if (activeWatch && activeWatch->notification) {
          UnregisterDeviceNotification(activeWatch->notification);
          activeWatch->notification = nullptr;
        }
        DestroyWindow(hwnd);
        return 0;

      case WM_DESTROY:
        PostQuitMessage(0);
        return 0;

      default:
        return DefWindowProcW(hwnd, message, wParam, lParam);
    }
  };
  windowClass.hInstance = instance;
  windowClass.lpszClassName = kWindowClassName;

  if (!RegisterClassExW(&windowClass) && GetLastError() != ERROR_CLASS_ALREADY_EXISTS) {
    SetEvent(state->readyEvent);
    return;
  }

  HWND hwnd = CreateWindowExW(
    0,
    kWindowClassName,
    kWindowTitle,
    0,
    0, 0, 0, 0,
    HWND_MESSAGE,
    nullptr,
    instance,
    nullptr
  );
  if (!hwnd) {
    SetEvent(state->readyEvent);
    return;
  }

  state->hwnd = hwnd;
  state->threadId = GetCurrentThreadId();

  DEV_BROADCAST_DEVICEINTERFACE_W filter = {};
  filter.dbcc_size = sizeof(filter);
  filter.dbcc_devicetype = DBT_DEVTYP_DEVICEINTERFACE;
  filter.dbcc_classguid = kHidInterfaceGuid;

  state->notification = RegisterDeviceNotificationW(
    hwnd,
    &filter,
    DEVICE_NOTIFY_WINDOW_HANDLE
  );
  SetEvent(state->readyEvent);

  if (!state->notification) {
    DestroyWindow(hwnd);
    return;
  }

  MSG message;
  while (GetMessageW(&message, nullptr, 0, 0) > 0) {
    TranslateMessage(&message);
    DispatchMessageW(&message);
  }
}

void StopActiveWatch() {
  HidWatchState* state = activeWatch;
  if (!state) return;

  if (state->hwnd) {
    PostMessageW(state->hwnd, WM_CLOSE, 0, 0);
  }
  if (state->thread.joinable()) {
    state->thread.join();
  }
  activeWatch = nullptr;
  if (state->callback) {
    state->callback->Release();
    delete state->callback;
    state->callback = nullptr;
  }
  if (state->readyEvent) {
    CloseHandle(state->readyEvent);
    state->readyEvent = nullptr;
  }
  delete state;
}

Napi::Value StartHidWatch(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "startHidWatch expects a callback").ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // The process owns one HID notification registration. Device instances
  // coordinate through MacchiatoDevice.startWatcher()/stopWatcher().
  if (activeWatch) return Napi::Boolean::New(env, true);

  HidWatchState* state = new HidWatchState();
  state->readyEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  if (!state->readyEvent) {
    delete state;
    return Napi::Boolean::New(env, false);
  }

  try {
    state->callback = new Napi::ThreadSafeFunction(
      Napi::ThreadSafeFunction::New(
        env,
        info[0].As<Napi::Function>(),
        "TwinkleTrayHidDeviceWatch",
        0,
        1
      )
    );
  } catch (const std::exception& error) {
    CloseHandle(state->readyEvent);
    delete state;
    Napi::Error::New(env, error.what()).ThrowAsJavaScriptException();
    return env.Undefined();
  }

  activeWatch = state;
  state->thread = std::thread(WatchThread, state);
  // WatchThread always signals readyEvent after either creating + registering
  // the window or failing setup, so waiting here cannot block indefinitely.
  WaitForSingleObject(state->readyEvent, INFINITE);

  if (!state->notification) {
    // The worker exits after a setup failure. If it is still stuck (for
    // example, a very slow window teardown), leave it alone rather than
    // blocking Electron's main thread indefinitely.
    if (state->hwnd) {
      PostMessageW(state->hwnd, WM_CLOSE, 0, 0);
    }
    if (state->thread.joinable()) state->thread.join();
    activeWatch = nullptr;
    state->callback->Release();
    delete state->callback;
    CloseHandle(state->readyEvent);
    delete state;
    return Napi::Boolean::New(env, false);
  }

  return Napi::Boolean::New(env, true);
}

Napi::Value StopHidWatch(const Napi::CallbackInfo& info) {
  Napi::Env env = info.Env();
  bool wasRunning = activeWatch != nullptr;
  StopActiveWatch();
  return Napi::Boolean::New(env, wasRunning);
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("startHidWatch", Napi::Function::New(env, StartHidWatch));
  exports.Set("stopHidWatch", Napi::Function::New(env, StopHidWatch));
  return exports;
}

}  // namespace

NODE_API_MODULE(windows_hid_devices, Init)
