{
  "targets": [
    {
      "target_name": "windows_brightness_keys",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_brightness_keys.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "libraries": [ "hid.lib" ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_window_utils",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_window_utils.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_power_events",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_power_events.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_window_material",
      "cflags!": [ "-fno-exceptions" ],
      "cflags_cc!": [ "-fno-exceptions" ],
      "sources": [ "windows_window_material.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'defines': [ 'NAPI_DISABLE_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_media_status",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "conditions": [
        ["OS=='win'", {
          "sources": [ "windows_media_status.cc" ]
        }],
      ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_app_startup",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "conditions": [
        ["OS=='win'", {
          "sources": [ "windows_app_startup.cc" ]
        }],
      ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_display_brightness",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_display_brightness.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_audio_device",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_audio_device.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "libraries": [ "ole32.lib", "propsys.lib", "uuid.lib" ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_key_state",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_key_state.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "libraries": [ "user32.lib" ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    },
    {
      "target_name": "windows_hid_devices",
      "cflags!": [ ],
      "cflags_cc!": [ ],
      "sources": [ "windows_hid_devices.cc" ],
      "include_dirs": [
        "<!@(node -p \"require('node-addon-api').include\")"
      ],
      "libraries": [ "user32.lib" ],
      'msvs_settings': {
        'VCCLCompilerTool': { "ExceptionHandling": 1 }
      },
      'defines': [ 'NAPI_CPP_EXCEPTIONS' ],
    }
  ]
}
