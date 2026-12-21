{
  "targets": [
    {
      "target_name": "history",
      "sources": [
        "src/history_kernel.cc",
        "src/history.cc"
      ],
      "includes": [
        "deps/zstd_sources.gypi",
        "deps/yyjson_sources.gypi"
      ],
      "defines": [
        "NAPI_VERSION=8",
        "_CRT_SECURE_NO_WARNINGS",
        # zstd 在 x86_64 默认引用 HUF 解码汇编（huf_decompress_amd64.S），而汇编文件不在
        # gyp 源清单内，mac/linux x64 链接会报 fixup error；关闭后走等价的 C fast loop
        # （仍按 BMI2 编译），压缩格式与解压结果逐字节不变
        "ZSTD_DISABLE_ASM"
      ],
      "cflags_cc": [ "-std=c++17" ],
      "xcode_settings": {
        "CLANG_CXX_LANGUAGE_STANDARD": "c++17",
        "GCC_ENABLE_CPP_EXCEPTIONS": "YES"
      },
      "msvs_settings": {
        "VCCLCompilerTool": {
          "AdditionalOptions": [ "/std:c++17", "/EHsc", "/utf-8" ]
        }
      },
      "conditions": [
        [ "OS=='mac' or OS=='linux'", {
          "cflags": [ "-fvisibility=hidden" ],
          "xcode_settings": {
            "OTHER_CFLAGS": [ "-fvisibility=hidden" ]
          },
          # zstd/yyjson 公开头文件给 API 函数挂了 visibility("default")，会顶掉上面的 hidden，
          # 把 200+ 个 ZSTD_* / yyjson_* 符号导出到动态符号表。Linux ELF 解析调用先查全局
          # 范围（宿主主程序排在 addon 前面），宿主内置的同名实现会抢占——Node 24.24 内置
          # zstd 1.6.0 后，addon.version() 返回的成了宿主的 1.6.0 而不是静态编入的 1.5.7；
          # 跨版本混调内部 API 还有结构体布局不一致的风险。置空可见性宏让符号按 hidden 收拢
          "defines": [
            "ZSTDLIB_VISIBLE=",
            "ZSTDERRORLIB_VISIBLE=",
            "yyjson_api="
          ]
        } ],
        # Linux：Node 的 common.gypi 默认给 cflags_cc 注入 -fno-exceptions，
        # 而 kernel 用 std::runtime_error 上报 diff 深度/分配失败，必须显式打开异常
        # （mac 由 GCC_ENABLE_CPP_EXCEPTIONS 打开，Windows 由 /EHsc 打开）
        [ "OS=='linux'", {
          "cflags_cc!": [ "-fno-exceptions" ],
          "cflags_cc": [ "-fexceptions" ]
        } ]
      ]
    }
  ]
}
