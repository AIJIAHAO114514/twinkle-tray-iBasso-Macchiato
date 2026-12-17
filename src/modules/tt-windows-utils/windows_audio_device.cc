#include <napi.h>

#include <windows.h>
#include <endpointvolume.h>
#include <mmdeviceapi.h>
#include <functiondiscoverykeys_devpkey.h>
#include <propsys.h>
#include <propvarutil.h>

#include <algorithm>
#include <atomic>
#include <cmath>
#include <string>

#pragma comment(lib, "ole32")
#pragma comment(lib, "propsys")

namespace {

std::string WideToUtf8(const wchar_t *wide) {
  if (wide == nullptr) return std::string();

  int size = WideCharToMultiByte(CP_UTF8, 0, wide, -1, nullptr, 0, nullptr, nullptr);
  if (size <= 1) return std::string();

  std::string out(static_cast<size_t>(size - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wide, -1, out.data(), size, nullptr, nullptr);
  return out;
}

std::wstring Utf8ToWide(const std::string &text) {
  if (text.empty()) return std::wstring();

  int size = MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                                 nullptr, 0);
  if (size <= 0) return std::wstring();

  std::wstring out(static_cast<size_t>(size), L'\0');
  MultiByteToWideChar(CP_UTF8, 0, text.data(), static_cast<int>(text.size()),
                      &out[0], size);
  return out;
}

std::string ReadStringProperty(IPropertyStore *store, const PROPERTYKEY &key) {
  if (store == nullptr) return std::string();

  PROPVARIANT value;
  PropVariantInit(&value);

  std::string out;
  if (SUCCEEDED(store->GetValue(key, &value))) {
    PWSTR text = nullptr;
    if (SUCCEEDED(PropVariantToStringAlloc(value, &text)) && text != nullptr) {
      out = WideToUtf8(text);
      CoTaskMemFree(text);
    }
  }

  PropVariantClear(&value);
  return out;
}

// Same value as PKEY_AudioEndpoint_FormFactor from mmdeviceapi.h. Defining the
// key locally avoids depending on the SDK's optional property-key import lib.
const PROPERTYKEY kAudioEndpointFormFactor = {
  { 0x1da5d803, 0xd492, 0x4edd, { 0x8c, 0x23, 0xe0, 0xc0, 0xff, 0xee, 0x7f, 0x0e } },
  0
};

std::string ReadFormFactor(IPropertyStore *store) {
  if (store == nullptr) return "unknown";

  PROPVARIANT value;
  PropVariantInit(&value);
  UINT32 formFactor = static_cast<UINT32>(UnknownFormFactor);
  std::string out = "unknown";
  if (SUCCEEDED(store->GetValue(kAudioEndpointFormFactor, &value)) &&
      SUCCEEDED(PropVariantToUInt32(value, &formFactor))) {
    switch (static_cast<EndpointFormFactor>(formFactor)) {
      case RemoteNetworkDevice: out = "remoteNetwork"; break;
      case Speakers: out = "speakers"; break;
      case LineLevel: out = "lineLevel"; break;
      case Headphones: out = "headphones"; break;
      case Microphone: out = "microphone"; break;
      case Headset: out = "headset"; break;
      case Handset: out = "handset"; break;
      case UnknownDigitalPassthrough: out = "digitalPassthrough"; break;
      case SPDIF: out = "spdif"; break;
      case DigitalAudioDisplayDevice: out = "digitalAudioDisplay"; break;
      case UnknownFormFactor: out = "unknown"; break;
      default: out = "unknown"; break;
    }
  }
  PropVariantClear(&value);
  return out;
}

// Short-lived COM apartment for individual queries and writes. Watcher
// registration keeps its own reference instead, because it is unregistered
// later through the same apartment.
class ComScope {
public:
  ComScope() {
    HRESULT hr = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
    // RPC_E_CHANGED_MODE means another apartment mode is already active on this
    // thread. That is fine: the enumerator still works, we just must not
    // uninitialize the apartment we did not create.
    initialized_ = SUCCEEDED(hr);
    usable_ = SUCCEEDED(hr) || hr == RPC_E_CHANGED_MODE;
  }

  ~ComScope() {
    if (initialized_) CoUninitialize();
  }

  bool usable() const { return usable_; }

private:
  bool initialized_ = false;
  bool usable_ = false;
};


// ── Default output switching ─────────────────────────────────────────
// Windows has no public API for changing the default playback device. The shell
// and the Settings app use this COM interface, which has stayed compatible from
// Windows 7 through Windows 11. It needs no elevation and no driver.
struct DeviceShareMode;

MIDL_INTERFACE("f8679f50-850a-41cf-9c72-430f290290c8")
IPolicyConfig : public IUnknown {
public:
  virtual HRESULT STDMETHODCALLTYPE GetMixFormat(PCWSTR, void **) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetDeviceFormat(PCWSTR, INT, void **) = 0;
  virtual HRESULT STDMETHODCALLTYPE ResetDeviceFormat(PCWSTR) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDeviceFormat(PCWSTR, void *, void *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetProcessingPeriod(PCWSTR, INT, LONGLONG *, LONGLONG *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetProcessingPeriod(PCWSTR, LONGLONG *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetShareMode(PCWSTR, DeviceShareMode *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetShareMode(PCWSTR, DeviceShareMode *) = 0;
  virtual HRESULT STDMETHODCALLTYPE GetPropertyValue(PCWSTR, const PROPERTYKEY &,
                                                     PROPVARIANT *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetPropertyValue(PCWSTR, const PROPERTYKEY &,
                                                     PROPVARIANT *) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetDefaultEndpoint(PCWSTR, ERole) = 0;
  virtual HRESULT STDMETHODCALLTYPE SetEndpointVisibility(PCWSTR, INT) = 0;
};

const CLSID CLSID_PolicyConfigClient = {
    0x870af99c, 0x171d, 0x4f9e,
    {0xaf, 0x0d, 0xe6, 0x3d, 0xf4, 0x0c, 0x2b, 0xc9}};

// ── Default render device notifications ──────────────────────────────
// IMMNotificationClient callbacks arrive on COM-owned threads, so the JS side is
// notified through a ThreadSafeFunction instead of polling.
class DefaultDeviceWatcher : public IMMNotificationClient {
public:
  explicit DefaultDeviceWatcher(Napi::ThreadSafeFunction callback)
      : callback_(callback), refs_(1) {
    // A copy of ThreadSafeFunction does not retain the underlying handle by
    // itself. Keep this watcher's own reference so an in-flight COM callback
    // can never race a global Release().
    callback_.Acquire();
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(InterlockedIncrement(&refs_));
  }

  ULONG STDMETHODCALLTYPE Release() override {
    LONG refs = InterlockedDecrement(&refs_);
    if (refs == 0) delete this;
    return static_cast<ULONG>(refs);
  }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **out) override {
    if (out == nullptr) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IMMNotificationClient)) {
      *out = static_cast<IMMNotificationClient *>(this);
      AddRef();
      return S_OK;
    }
    *out = nullptr;
    return E_NOINTERFACE;
  }

  HRESULT STDMETHODCALLTYPE OnDefaultDeviceChanged(EDataFlow flow, ERole role,
                                                   LPCWSTR /*deviceId*/) override {
    // eConsole is the role GetDefaultAudioEndpoint(eRender, eConsole) reports,
    // which is what the tray icon reflects.
    if (flow == eRender && role == eConsole && alive_.load()) {
      callback_.NonBlockingCall();
    }
    return S_OK;
  }

  HRESULT STDMETHODCALLTYPE OnDeviceAdded(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceRemoved(LPCWSTR) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnDeviceStateChanged(LPCWSTR, DWORD) override { return S_OK; }
  HRESULT STDMETHODCALLTYPE OnPropertyValueChanged(LPCWSTR, const PROPERTYKEY) override {
    return S_OK;
  }

  // Called before the ThreadSafeFunction is released, so a late COM callback
  // cannot touch a dead function reference.
  void Disable() { alive_.store(false); }

private:
  ~DefaultDeviceWatcher() { callback_.Release(); }

  Napi::ThreadSafeFunction callback_;
  std::atomic<bool> alive_{true};
  LONG refs_;
};

Napi::ThreadSafeFunction g_watchCallback;
DefaultDeviceWatcher *g_watcher = nullptr;
IMMDeviceEnumerator *g_watchEnumerator = nullptr;
// The enumerator is unregistered through the same apartment that registered
// it, so keep our CoInitializeEx reference until the watcher stops.
bool g_watchComInitialized = false;

// Shared by normal shutdown and the registration-failure path. Keeping the
// cleanup in one place prevents one path from releasing the ThreadSafeFunction
// while leaving a stale wrapper behind for a later stop.
void StopDefaultDeviceWatchInternal(bool unregister) {
  if (g_watcher != nullptr) g_watcher->Disable();

  if (unregister && g_watchEnumerator != nullptr && g_watcher != nullptr) {
    g_watchEnumerator->UnregisterEndpointNotificationCallback(g_watcher);
  }
  if (g_watcher != nullptr) {
    g_watcher->Release();
    g_watcher = nullptr;
  }
  if (g_watchEnumerator != nullptr) {
    g_watchEnumerator->Release();
    g_watchEnumerator = nullptr;
  }
  if (g_watchCallback) {
    // Release() does not clear the wrapper. Reset it before releasing so even a
    // duplicate stop cannot release the same thread-safe function twice.
    Napi::ThreadSafeFunction callback = g_watchCallback;
    g_watchCallback = Napi::ThreadSafeFunction();
    callback.Release();
  }
  if (g_watchComInitialized) {
    CoUninitialize();
    g_watchComInitialized = false;
  }
}

// ── Endpoint volume notifications ────────────────────────────────────
// Volume keys and other apps change an endpoint on COM-owned threads. The watch
// below forwards those changes to JS so the panel never has to poll.
class EndpointVolumeWatcher : public IAudioEndpointVolumeCallback {
public:
  explicit EndpointVolumeWatcher(Napi::ThreadSafeFunction callback)
      : callback_(callback), refs_(1) {
    callback_.Acquire();
  }

  ULONG STDMETHODCALLTYPE AddRef() override {
    return static_cast<ULONG>(InterlockedIncrement(&refs_));
  }

  ULONG STDMETHODCALLTYPE Release() override {
    LONG refs = InterlockedDecrement(&refs_);
    if (refs == 0) delete this;
    return static_cast<ULONG>(refs);
  }

  HRESULT STDMETHODCALLTYPE QueryInterface(REFIID riid, void **out) override {
    if (out == nullptr) return E_POINTER;
    if (riid == __uuidof(IUnknown) || riid == __uuidof(IAudioEndpointVolumeCallback)) {
      *out = static_cast<IAudioEndpointVolumeCallback *>(this);
      AddRef();
      return S_OK;
    }
    *out = nullptr;
    return E_NOINTERFACE;
  }

  HRESULT STDMETHODCALLTYPE OnNotify(PAUDIO_VOLUME_NOTIFICATION_DATA /*data*/) override {
    if (alive_.load()) callback_.NonBlockingCall();
    return S_OK;
  }

  void Disable() { alive_.store(false); }

private:
  ~EndpointVolumeWatcher() { callback_.Release(); }

  Napi::ThreadSafeFunction callback_;
  std::atomic<bool> alive_{true};
  LONG refs_;
};

Napi::ThreadSafeFunction *g_volumeWatchCallback = nullptr;
EndpointVolumeWatcher *g_volumeWatcher = nullptr;
IAudioEndpointVolume *g_volumeEndpoint = nullptr;
bool g_volumeComInitialized = false;

void StopEndpointVolumeWatchInternal() {
  if (g_volumeWatcher != nullptr) g_volumeWatcher->Disable();
  if (g_volumeEndpoint != nullptr && g_volumeWatcher != nullptr) {
    g_volumeEndpoint->UnregisterControlChangeNotify(g_volumeWatcher);
  }
  if (g_volumeEndpoint != nullptr) {
    g_volumeEndpoint->Release();
    g_volumeEndpoint = nullptr;
  }
  if (g_volumeWatcher != nullptr) {
    g_volumeWatcher->Release();
    g_volumeWatcher = nullptr;
  }
  if (g_volumeWatchCallback != nullptr) {
    g_volumeWatchCallback->Release();
    delete g_volumeWatchCallback;
    g_volumeWatchCallback = nullptr;
  }
  if (g_volumeComInitialized) {
    CoUninitialize();
    g_volumeComInitialized = false;
  }
}

std::wstring ReadDeviceId(IMMDevice *device) {
  if (device == nullptr) return std::wstring();

  LPWSTR deviceId = nullptr;
  std::wstring out;
  if (SUCCEEDED(device->GetId(&deviceId)) && deviceId != nullptr) {
    out.assign(deviceId);
    CoTaskMemFree(deviceId);
  }
  return out;
}

HRESULT OpenRenderDevice(IMMDeviceEnumerator *enumerator, const std::wstring &id,
                         IMMDevice **device) {
  if (enumerator == nullptr || device == nullptr) return E_POINTER;
  *device = nullptr;
  if (id.empty()) return enumerator->GetDefaultAudioEndpoint(eRender, eConsole, device);
  return enumerator->GetDevice(id.c_str(), device);
}

HRESULT OpenEndpointVolume(IMMDevice *device, IAudioEndpointVolume **volume) {
  if (device == nullptr || volume == nullptr) return E_POINTER;
  *volume = nullptr;
  return device->Activate(__uuidof(IAudioEndpointVolume), CLSCTX_ALL, nullptr,
                          reinterpret_cast<void **>(volume));
}

Napi::Object BuildRenderDevice(Napi::Env env, IPropertyStore *store,
                               const std::wstring &id, bool isDefault) {
  std::string endpointName = ReadStringProperty(store, PKEY_Device_FriendlyName);
  std::string deviceName = ReadStringProperty(store, PKEY_DeviceInterface_FriendlyName);

  std::string displayName = endpointName;
  if (!deviceName.empty() && endpointName.find(deviceName) == std::string::npos) {
    displayName = endpointName.empty() ? deviceName : (endpointName + " (" + deviceName + ")");
  }

  Napi::Object out = Napi::Object::New(env);
  out.Set("endpointName", Napi::String::New(env, endpointName));
  out.Set("deviceName", Napi::String::New(env, deviceName));
  out.Set("displayName", Napi::String::New(env, displayName));
  out.Set("id", Napi::String::New(env, WideToUtf8(id.c_str())));
  out.Set("isDefault", Napi::Boolean::New(env, isDefault));
  out.Set("formFactor", Napi::String::New(env, ReadFormFactor(store)));
  return out;
}

}  // namespace

// Returns every active render endpoint:
//   [{ endpointName, deviceName, displayName, id, isDefault, formFactor }]
// isDefault reflects the eConsole role, which is what the tray icon follows.
Napi::Value GetRenderDevices(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  ComScope com;
  if (!com.usable()) return Napi::Array::New(env);

  IMMDeviceEnumerator *enumerator = nullptr;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (FAILED(hr) || enumerator == nullptr) return Napi::Array::New(env);

  std::wstring defaultId;
  IMMDevice *defaultDevice = nullptr;
  if (SUCCEEDED(enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &defaultDevice))) {
    defaultId = ReadDeviceId(defaultDevice);
  }
  if (defaultDevice != nullptr) defaultDevice->Release();

  IMMDeviceCollection *collection = nullptr;
  hr = enumerator->EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE, &collection);
  if (FAILED(hr) || collection == nullptr) {
    enumerator->Release();
    return Napi::Array::New(env);
  }

  UINT count = 0;
  collection->GetCount(&count);

  // Grow only after a device has been read successfully. Preallocating count
  // and skipping failures would leave holes, which JS treats as undefined
  // entries instead of simply omitting the unavailable endpoint.
  Napi::Array result = Napi::Array::New(env);
  uint32_t written = 0;

  for (UINT i = 0; i < count; ++i) {
    IMMDevice *device = nullptr;
    if (FAILED(collection->Item(i, &device)) || device == nullptr) continue;

    IPropertyStore *store = nullptr;
    if (SUCCEEDED(device->OpenPropertyStore(STGM_READ, &store)) && store != nullptr) {
      const std::wstring id = ReadDeviceId(device);
      if (!id.empty()) {
        const bool isDefault = id == defaultId;
        result.Set(written++, BuildRenderDevice(env, store, id, isDefault));
      }
      store->Release();
    }

    device->Release();
  }

  collection->Release();
  enumerator->Release();
  return result;
}

// Switches the default playback endpoint to the given device id. Windows keeps
// separate defaults per role, so all three are updated; a failure on the
// communications role alone is not treated as a failure for the button.
Napi::Value SetDefaultRenderDevice(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "setDefaultRenderDevice expects a device id")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  const std::wstring deviceId = Utf8ToWide(info[0].As<Napi::String>().Utf8Value());
  Napi::Object result = Napi::Object::New(env);

  if (deviceId.empty()) {
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("message", Napi::String::New(env, "empty device id"));
    return result;
  }

  ComScope com;
  if (!com.usable()) {
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("message", Napi::String::New(env, "COM is not available"));
    return result;
  }

  IPolicyConfig *policy = nullptr;
  HRESULT hr = CoCreateInstance(CLSID_PolicyConfigClient, nullptr, CLSCTX_ALL,
                                __uuidof(IPolicyConfig),
                                reinterpret_cast<void **>(&policy));
  if (FAILED(hr) || policy == nullptr) {
    char message[64];
    sprintf_s(message, "policy client failed (0x%08X)", static_cast<unsigned>(hr));
    result.Set("ok", Napi::Boolean::New(env, false));
    result.Set("message", Napi::String::New(env, message));
    return result;
  }

  const HRESULT console = policy->SetDefaultEndpoint(deviceId.c_str(), eConsole);
  const HRESULT multimedia = policy->SetDefaultEndpoint(deviceId.c_str(), eMultimedia);
  policy->SetDefaultEndpoint(deviceId.c_str(), eCommunications);
  policy->Release();

  const bool ok = SUCCEEDED(console) && SUCCEEDED(multimedia);
  result.Set("ok", Napi::Boolean::New(env, ok));
  if (!ok) {
    char message[64];
    const HRESULT first = FAILED(console) ? console : multimedia;
    sprintf_s(message, "SetDefaultEndpoint failed (0x%08X)", static_cast<unsigned>(first));
    result.Set("message", Napi::String::New(env, message));
  }
  return result;
}

// Returns the default render (playback) endpoint:
//   { endpointName, deviceName, displayName, id }
// or null when no default render device is available.
//
// endpointName comes from PKEY_Device_FriendlyName (e.g. "Speakers").
// deviceName comes from PKEY_DeviceInterface_FriendlyName (e.g. "Macchiato").
// displayName mirrors what Windows itself shows: "endpointName (deviceName)".
Napi::Value GetDefaultRenderDevice(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  ComScope com;
  if (!com.usable()) return env.Null();

  IMMDeviceEnumerator *enumerator = nullptr;
  IMMDevice *device = nullptr;
  IPropertyStore *store = nullptr;
  Napi::Value result = env.Null();

  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (SUCCEEDED(hr) && enumerator != nullptr) {
    hr = enumerator->GetDefaultAudioEndpoint(eRender, eConsole, &device);
  }

  if (SUCCEEDED(hr) && device != nullptr) {
    hr = device->OpenPropertyStore(STGM_READ, &store);
  }

  if (SUCCEEDED(hr) && store != nullptr) {
    std::string endpointName = ReadStringProperty(store, PKEY_Device_FriendlyName);
    std::string deviceName = ReadStringProperty(store, PKEY_DeviceInterface_FriendlyName);

    // Windows already folds the device name into the endpoint name for most
    // endpoints ("Speakers (Macchiato)"), so only append it when it is missing.
    std::string displayName = endpointName;
    if (!deviceName.empty() && endpointName.find(deviceName) == std::string::npos) {
      displayName = endpointName.empty() ? deviceName : (endpointName + " (" + deviceName + ")");
    }

    std::string id;
    LPWSTR deviceId = nullptr;
    if (SUCCEEDED(device->GetId(&deviceId)) && deviceId != nullptr) {
      id = WideToUtf8(deviceId);
      CoTaskMemFree(deviceId);
    }

    Napi::Object out = Napi::Object::New(env);
    out.Set("endpointName", Napi::String::New(env, endpointName));
    out.Set("deviceName", Napi::String::New(env, deviceName));
    out.Set("displayName", Napi::String::New(env, displayName));
    out.Set("id", Napi::String::New(env, id));
    out.Set("formFactor", Napi::String::New(env, ReadFormFactor(store)));
    result = out;
  }

  if (store != nullptr) store->Release();
  if (device != nullptr) device->Release();
  if (enumerator != nullptr) enumerator->Release();

  return result;
}

// Registers a callback that fires whenever the default playback endpoint changes.
// Returns false when COM refuses to hand out an enumerator, which lets the
// caller fall back to polling.
Napi::Value StartDefaultDeviceWatch(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsFunction()) {
    Napi::TypeError::New(env, "startDefaultDeviceWatch expects a callback")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }
  if (g_watcher != nullptr) return Napi::Boolean::New(env, true);

  // Hold our apartment reference until StopDefaultDeviceWatch. Unregistering
  // through a different apartment is not guaranteed to reach the registration.
  // RPC_E_CHANGED_MODE means another mode already owns COM on this thread; that
  // is usable, but we must not uninitialize a reference we did not create.
  const HRESULT comResult = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(comResult) && comResult != RPC_E_CHANGED_MODE) {
    return Napi::Boolean::New(env, false);
  }
  g_watchComInitialized = SUCCEEDED(comResult);

  IMMDeviceEnumerator *enumerator = nullptr;
  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (FAILED(hr) || enumerator == nullptr) {
    if (g_watchComInitialized) {
      CoUninitialize();
      g_watchComInitialized = false;
    }
    return Napi::Boolean::New(env, false);
  }

  g_watchCallback = Napi::ThreadSafeFunction::New(
      env, info[0].As<Napi::Function>(), "defaultAudioDeviceWatch", 0, 1);

  g_watcher = new DefaultDeviceWatcher(g_watchCallback);
  // Keep the enumerator alive: unregistering needs the same instance.
  g_watchEnumerator = enumerator;
  hr = enumerator->RegisterEndpointNotificationCallback(g_watcher);

  if (FAILED(hr)) {
    // Registration never succeeded, so all resources must be torn down through
    // the same path as a normal stop, without attempting to unregister.
    StopDefaultDeviceWatchInternal(false);
    return Napi::Boolean::New(env, false);
  }

  return Napi::Boolean::New(env, true);
}

Napi::Value StopDefaultDeviceWatch(const Napi::CallbackInfo &info) {
  StopDefaultDeviceWatchInternal(true);
  return Napi::Boolean::New(info.Env(), true);
}

// Reads the Windows volume and mute state for a playback endpoint id. Passing
// an empty id reads the current default render endpoint.
Napi::Value GetRenderDeviceVolume(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 1 || !info[0].IsString()) {
    Napi::TypeError::New(env, "getRenderDeviceVolume expects a device id")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ComScope com;
  if (!com.usable()) return env.Null();

  const std::wstring deviceId = Utf8ToWide(info[0].As<Napi::String>().Utf8Value());
  IMMDeviceEnumerator *enumerator = nullptr;
  IMMDevice *device = nullptr;
  IAudioEndpointVolume *volume = nullptr;
  Napi::Value result = env.Null();

  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (SUCCEEDED(hr) && enumerator != nullptr) {
    hr = OpenRenderDevice(enumerator, deviceId, &device);
  }
  if (SUCCEEDED(hr) && device != nullptr) {
    hr = OpenEndpointVolume(device, &volume);
  }

  if (SUCCEEDED(hr) && volume != nullptr) {
    float scalar = 0.0f;
    BOOL muted = FALSE;
    if (SUCCEEDED(volume->GetMasterVolumeLevelScalar(&scalar)) &&
        SUCCEEDED(volume->GetMute(&muted))) {
      Napi::Object state = Napi::Object::New(env);
      state.Set("volume", Napi::Number::New(env, std::lround(scalar * 100.0f)));
      state.Set("muted", Napi::Boolean::New(env, muted != FALSE));
      result = state;
    }
  }

  if (volume != nullptr) volume->Release();
  if (device != nullptr) device->Release();
  if (enumerator != nullptr) enumerator->Release();
  return result;
}

Napi::Value SetRenderDeviceVolume(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsNumber()) {
    Napi::TypeError::New(env, "setRenderDeviceVolume expects a device id and volume")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ComScope com;
  if (!com.usable()) return Napi::Boolean::New(env, false);

  const std::wstring deviceId = Utf8ToWide(info[0].As<Napi::String>().Utf8Value());
  int level = info[1].As<Napi::Number>().Int32Value();
  level = std::max(0, std::min(100, level));

  IMMDeviceEnumerator *enumerator = nullptr;
  IMMDevice *device = nullptr;
  IAudioEndpointVolume *volume = nullptr;
  bool ok = false;

  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (SUCCEEDED(hr) && enumerator != nullptr) {
    hr = OpenRenderDevice(enumerator, deviceId, &device);
  }
  if (SUCCEEDED(hr) && device != nullptr) {
    hr = OpenEndpointVolume(device, &volume);
  }

  if (SUCCEEDED(hr) && volume != nullptr) {
    hr = volume->SetMasterVolumeLevelScalar(static_cast<float>(level) / 100.0f, nullptr);
    if (SUCCEEDED(hr)) {
      // Moving the volume up while muted should make the device audible, just
      // like the Windows volume keys.
      volume->SetMute(FALSE, nullptr);
      ok = true;
    }
  }

  if (volume != nullptr) volume->Release();
  if (device != nullptr) device->Release();
  if (enumerator != nullptr) enumerator->Release();
  return Napi::Boolean::New(env, ok);
}

Napi::Value SetRenderDeviceMuted(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsBoolean()) {
    Napi::TypeError::New(env, "setRenderDeviceMuted expects a device id and a boolean")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  ComScope com;
  if (!com.usable()) return Napi::Boolean::New(env, false);

  const std::wstring deviceId = Utf8ToWide(info[0].As<Napi::String>().Utf8Value());
  const bool muted = info[1].As<Napi::Boolean>().Value();

  IMMDeviceEnumerator *enumerator = nullptr;
  IMMDevice *device = nullptr;
  IAudioEndpointVolume *volume = nullptr;
  bool ok = false;

  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (SUCCEEDED(hr) && enumerator != nullptr) {
    hr = OpenRenderDevice(enumerator, deviceId, &device);
  }
  if (SUCCEEDED(hr) && device != nullptr) {
    hr = OpenEndpointVolume(device, &volume);
  }
  if (SUCCEEDED(hr) && volume != nullptr) {
    ok = SUCCEEDED(volume->SetMute(muted ? TRUE : FALSE, nullptr));
  }

  if (volume != nullptr) volume->Release();
  if (device != nullptr) device->Release();
  if (enumerator != nullptr) enumerator->Release();
  return Napi::Boolean::New(env, ok);
}

// Watches one endpoint. The service re-registers when the default output
// changes; stop is called first so the old callback can never outlive its JS
// environment.
Napi::Value StartEndpointVolumeWatch(const Napi::CallbackInfo &info) {
  Napi::Env env = info.Env();

  if (info.Length() < 2 || !info[0].IsString() || !info[1].IsFunction()) {
    Napi::TypeError::New(env, "startEndpointVolumeWatch expects a device id and callback")
        .ThrowAsJavaScriptException();
    return env.Undefined();
  }

  // Stop first; that also releases the apartment reference held by the old
  // watcher. The new watcher keeps its own reference until it is stopped.
  StopEndpointVolumeWatchInternal();
  const HRESULT comResult = CoInitializeEx(nullptr, COINIT_APARTMENTTHREADED);
  if (FAILED(comResult) && comResult != RPC_E_CHANGED_MODE) {
    return Napi::Boolean::New(env, false);
  }
  g_volumeComInitialized = SUCCEEDED(comResult);

  const std::wstring deviceId = Utf8ToWide(info[0].As<Napi::String>().Utf8Value());
  IMMDeviceEnumerator *enumerator = nullptr;
  IMMDevice *device = nullptr;
  IAudioEndpointVolume *volume = nullptr;

  HRESULT hr = CoCreateInstance(__uuidof(MMDeviceEnumerator), nullptr, CLSCTX_ALL,
                                __uuidof(IMMDeviceEnumerator),
                                reinterpret_cast<void **>(&enumerator));
  if (SUCCEEDED(hr) && enumerator != nullptr) {
    hr = OpenRenderDevice(enumerator, deviceId, &device);
  }
  if (SUCCEEDED(hr) && device != nullptr) {
    hr = OpenEndpointVolume(device, &volume);
  }

  if (enumerator != nullptr) enumerator->Release();
  if (device != nullptr) device->Release();
  if (FAILED(hr) || volume == nullptr) {
    if (volume != nullptr) volume->Release();
    StopEndpointVolumeWatchInternal();
    return Napi::Boolean::New(env, false);
  }

  g_volumeWatchCallback = new Napi::ThreadSafeFunction(
      Napi::ThreadSafeFunction::New(env, info[1].As<Napi::Function>(),
                                    "endpointVolumeWatch", 0, 1));
  g_volumeWatcher = new EndpointVolumeWatcher(*g_volumeWatchCallback);
  g_volumeEndpoint = volume;

  hr = volume->RegisterControlChangeNotify(g_volumeWatcher);
  if (FAILED(hr)) {
    StopEndpointVolumeWatchInternal();
    return Napi::Boolean::New(env, false);
  }

  return Napi::Boolean::New(env, true);
}

Napi::Value StopEndpointVolumeWatch(const Napi::CallbackInfo &info) {
  StopEndpointVolumeWatchInternal();
  return Napi::Boolean::New(info.Env(), true);
}

Napi::Object Init(Napi::Env env, Napi::Object exports) {
  exports.Set("getDefaultRenderDevice", Napi::Function::New(env, GetDefaultRenderDevice));
  exports.Set("getRenderDevices", Napi::Function::New(env, GetRenderDevices));
  exports.Set("setDefaultRenderDevice", Napi::Function::New(env, SetDefaultRenderDevice));
  exports.Set("getRenderDeviceVolume", Napi::Function::New(env, GetRenderDeviceVolume));
  exports.Set("setRenderDeviceVolume", Napi::Function::New(env, SetRenderDeviceVolume));
  exports.Set("setRenderDeviceMuted", Napi::Function::New(env, SetRenderDeviceMuted));
  exports.Set("startEndpointVolumeWatch", Napi::Function::New(env, StartEndpointVolumeWatch));
  exports.Set("stopEndpointVolumeWatch", Napi::Function::New(env, StopEndpointVolumeWatch));
  exports.Set("startDefaultDeviceWatch", Napi::Function::New(env, StartDefaultDeviceWatch));
  exports.Set("stopDefaultDeviceWatch", Napi::Function::New(env, StopDefaultDeviceWatch));
  return exports;
}

NODE_API_MODULE(windows_audio_device, Init)
