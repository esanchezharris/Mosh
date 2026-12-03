# MoshOttMeasure: a developer tool that measures an installed multiband compressor
# (Xfer OTT) so Mosh OTT can be held to its behaviour. It hosts the VST3 through JUCE's
# headless host module: no editor is ever created, nothing is written into the plugin
# bundle, and only numbers leave the tool (tests/fixtures/ott). Off by default; never
# part of the gate, CI or the package. Enable with -DMOSH_BUILD_OTT_MEASURE=ON.
#
# Build it in a directory of its own so the app's build tree is left alone, with its own
# FETCHCONTENT_BASE_DIR (two build trees must not share one):
#
#   cmake -S . -B build-ott-measure -G Ninja -DCMAKE_BUILD_TYPE=Release \
#       -DMOSH_BUILD_APP=OFF -DMOSH_BUILD_UI=OFF -DMOSH_BUILD_TESTS=OFF \
#       -DMOSH_BUILD_PLUGIN_FIXTURES=OFF -DMOSH_BUILD_REIMAGINE_PLUGIN=OFF \
#       -DMOSH_BUILD_OTT_MEASURE=ON \
#       -DFETCHCONTENT_BASE_DIR=$HOME/Library/Mosh/work/fc/<checkout>-ott-measure
#   cmake --build build-ott-measure --target MoshOttMeasure
#
# Then: MoshOttMeasure dump | measure --out tests/fixtures/ott | compare --reference
# tests/fixtures/ott/reference-48k.json, and tools/ott-measure/fit.py for the model.

juce_add_console_app(MoshOttMeasure PRODUCT_NAME "MoshOttMeasure")

target_sources(MoshOttMeasure PRIVATE
    main.cpp
    ${CMAKE_SOURCE_DIR}/src/plugins/moshfx/MoshOTTDsp.cpp)

target_include_directories(MoshOttMeasure PRIVATE ${CMAKE_SOURCE_DIR}/src)

target_compile_definitions(MoshOttMeasure PRIVATE
    JUCE_PLUGINHOST_VST3=1
    JUCE_PLUGINHOST_AU=0
    JUCE_USE_CURL=0
    JUCE_WEB_BROWSER=0
    JUCE_STANDALONE_APPLICATION=1)

target_link_libraries(MoshOttMeasure PRIVATE
    juce::juce_audio_processors_headless
    juce::juce_recommended_config_flags)
