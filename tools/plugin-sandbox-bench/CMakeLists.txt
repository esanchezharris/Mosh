# MoshPluginSandboxBench: measures the cost of hosting one third-party VST3 in a helper
# process (shared-memory block hand-off, os_sync_wait_on_address wake-ups) against hosting
# it in-process, and times crash/hang recovery. The measuring half of
# docs/PLUGIN-SANDBOX-DESIGN-2026-12-13.md. Off by default; never part of the gate, CI or
# the package. Enable with -DMOSH_BUILD_PLUGIN_SANDBOX_BENCH=ON.
#
# Build it in a directory of its own, with its own FETCHCONTENT_BASE_DIR:
#
#   cmake -S . -B build-sandbox-bench -G Ninja -DCMAKE_BUILD_TYPE=Release \
#       -DMOSH_BUILD_APP=OFF -DMOSH_BUILD_UI=OFF -DMOSH_BUILD_TESTS=OFF \
#       -DMOSH_BUILD_PLUGIN_FIXTURES=OFF -DMOSH_BUILD_REIMAGINE_PLUGIN=OFF \
#       -DMOSH_BUILD_PLUGIN_SANDBOX_BENCH=ON \
#       -DFETCHCONTENT_BASE_DIR=$HOME/Library/Mosh/work/fc/<checkout>-sandbox-bench
#   cmake --build build-sandbox-bench --target MoshPluginSandboxBench
#
# Then: MoshPluginSandboxBench bench --plugin "/Library/Audio/Plug-Ins/VST3/<X>.vst3"
# (main.cpp lists the options). macOS 14.4 or later: the wake-ups use os_sync_wait_on_address.

juce_add_console_app(MoshPluginSandboxBench PRODUCT_NAME "MoshPluginSandboxBench")

target_sources(MoshPluginSandboxBench PRIVATE main.cpp)

target_compile_definitions(MoshPluginSandboxBench PRIVATE
    JUCE_PLUGINHOST_VST3=1
    JUCE_PLUGINHOST_AU=0
    JUCE_USE_CURL=0
    JUCE_WEB_BROWSER=0
    JUCE_STANDALONE_APPLICATION=1
    JUCE_MODAL_LOOPS_PERMITTED=1)   # runDispatchLoopUntil pumps both processes' message threads

# The app's deployment target is 11.0; this developer tool calls 14.4 API unguarded.
target_compile_options(MoshPluginSandboxBench PRIVATE -Wno-unguarded-availability-new)

target_link_libraries(MoshPluginSandboxBench PRIVATE
    juce::juce_audio_processors_headless
    juce::juce_recommended_config_flags)
