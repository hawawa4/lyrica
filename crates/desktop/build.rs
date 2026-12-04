fn main() {
    // cpal's Android backend is oboe, a C++ library, and nothing links the
    // NDK's C++ runtime for it: the app dies at `System.loadLibrary` with
    // "cannot locate symbol __cxa_pure_virtual". Link libc++ statically so
    // there's no `libc++_shared.so` to ship alongside.
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("android") {
        println!("cargo:rustc-link-arg=-lc++_static");
        println!("cargo:rustc-link-arg=-lc++abi");
    }
    tauri_build::build()
}
