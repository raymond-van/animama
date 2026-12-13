{
  "targets": [
    {
      "target_name": "animama_input_hook",
      "sources": ["src/addon.cc"],
      "defines": ["NAPI_VERSION=8"],
      "conditions": [
        [
          "OS=='mac'",
          {
            "sources": ["src/hook_mac.cc"],
            "xcode_settings": {
              "CLANG_CXX_LANGUAGE_STANDARD": "c++20",
              "MACOSX_DEPLOYMENT_TARGET": "15.0",
              "OTHER_LDFLAGS": ["-Wl,-S"]
            },
            "link_settings": {
              "libraries": [
                "-framework ApplicationServices",
                "-framework CoreFoundation"
              ]
            }
          }
        ],
        [
          "OS=='win'",
          {
            "sources": ["src/hook_windows.cc"],
            "defines": ["UNICODE", "_UNICODE", "WIN32_LEAN_AND_MEAN"],
            "msvs_settings": {
              "VCCLCompilerTool": {
                "AdditionalOptions": ["/std:c++20", "/Brepro"]
              },
              "VCLinkerTool": {
                "AdditionalOptions": ["/Brepro", "/PDBALTPATH:%_PDB%"]
              }
            },
            "libraries": ["user32.lib"]
          }
        ],
        [
          "OS=='linux'",
          {
            "sources": ["src/hook_linux.cc", "src/hook_linux_portal.cc"],
            "cflags_cc": [
              "-std=c++20",
              "-Wall",
              "-Wextra",
              "<!@(pkg-config --cflags gio-2.0)"
            ],
            "libraries": ["-lX11", "-lXi", "<!@(pkg-config --libs gio-2.0)"]
          }
        ],
        [
          "OS!='mac' and OS!='win' and OS!='linux'",
          { "sources": ["src/hook_unsupported.cc"] }
        ]
      ]
    }
  ]
}
