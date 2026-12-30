cmake_minimum_required(VERSION 3.21)
project(OrbisHost VERSION 0.1.37 LANGUAGES CXX)
set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
find_package(Qt6 6.8 REQUIRED COMPONENTS Core Gui Widgets Quick QuickControls2 Network Concurrent)
qt_standard_project_setup(REQUIRES 6.8)
set(ORBIS_DEFAULT_RELAY "wss://orbising.com/relay" CACHE STRING "Default registration and Relay server")
option(ORBIS_QA_BUILD "Keep Host data and activation separate from the user installation" OFF)
set(ORBIS_QA_ACTIVATION_FILE "" CACHE FILEPATH "Private activation JSON to copy into the runtime")
if(ORBIS_QA_ACTIVATION_FILE AND NOT ORBIS_QA_BUILD)
  message(FATAL_ERROR "ORBIS_QA_ACTIVATION_FILE requires ORBIS_QA_BUILD=ON")
endif()
include(CTest)
# CI-PERF-06: compile shared Host support, controller and QML surface sources once
# instead of recompiling them across OrbisHost and 15 test executables.
# CI-PERF-19: keep release version churn out of QML, MOC and test compile keys.
set_source_files_properties(src/HostVersion.cpp PROPERTIES COMPILE_DEFINITIONS "ORBIS_VERSION=\"${PROJECT_VERSION}\"")
qt_add_library(orbis-host-support STATIC
  src/HostVersion.cpp src/HostVersion.h
  src/StartupSettings.cpp src/StartupSettings.h
  src/HostBridgeOutput.cpp src/HostBridgeOutput.h
  src/DiagnosticLogModel.cpp src/DiagnosticLogModel.h
  src/CredentialStore.cpp src/CredentialStore.h)
target_include_directories(orbis-host-support PUBLIC src)
target_link_libraries(orbis-host-support PUBLIC Qt6::Core PRIVATE $<$<PLATFORM_ID:Windows>:crypt32>)
if(APPLE)
  target_link_libraries(orbis-host-support PUBLIC "-framework Security" "-framework CoreFoundation")
endif()

if(APPLE)
  enable_language(OBJCXX)
  set_source_files_properties(src/FolderPickerMac.mm src/MacDesktopPermissions.mm PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
endif()

qt_add_library(orbis-host-controller STATIC
  src/HostController.cpp src/HostController.h src/TrayResourceMenu.cpp src/TrayResourceMenu.h
  src/MacDesktopPermissions.h
  $<$<PLATFORM_ID:Darwin>:src/FolderPickerMac.mm>
  $<$<PLATFORM_ID:Darwin>:src/MacDesktopPermissions.mm>)
target_include_directories(orbis-host-controller PUBLIC src)
target_compile_definitions(orbis-host-controller PUBLIC
  ORBIS_DEFAULT_RELAY="${ORBIS_DEFAULT_RELAY}"
  $<$<BOOL:${BUILD_TESTING}>:ORBIS_SMOKE_INTERACTION>
  $<$<BOOL:${ORBIS_QA_BUILD}>:ORBIS_QA_BUILD=1>)
target_link_libraries(orbis-host-controller PUBLIC
  orbis-host-support Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::Concurrent
  $<$<PLATFORM_ID:Windows>:shell32 ole32>)
if(APPLE)
  target_link_libraries(orbis-host-controller PUBLIC "-framework AppKit" "-framework ApplicationServices" "-framework CoreGraphics")
endif()

qt_add_executable(OrbisHost WIN32 src/main.cpp src/MotionPreferences.cpp src/MotionPreferences.h)
if(WIN32)
  target_sources(OrbisHost PRIVATE src/app.rc)
endif()
if(ORBIS_QA_BUILD)
  target_compile_definitions(OrbisHost PRIVATE ORBIS_QA_BUILD=1)
  set_target_properties(OrbisHost PROPERTIES OUTPUT_NAME "OrbisHost-QA")
  if(APPLE)
    set_target_properties(OrbisHost PROPERTIES OUTPUT_NAME "Orbis Host QA"
      MACOSX_BUNDLE_GUI_IDENTIFIER "com.orbis.host.qa" MACOSX_BUNDLE_BUNDLE_NAME "Orbis Host QA")
    set(_qa_runtime "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/Resources/runtime")
  else()
    set(_qa_runtime "$<TARGET_FILE_DIR:OrbisHost>/runtime")
  endif()
  if(ORBIS_QA_ACTIVATION_FILE)
    if(NOT EXISTS "${ORBIS_QA_ACTIVATION_FILE}")
      message(FATAL_ERROR "The specified activation file does not exist")
    endif()
    set_property(TARGET OrbisHost APPEND PROPERTY LINK_DEPENDS "${ORBIS_QA_ACTIVATION_FILE}")
    add_custom_command(TARGET OrbisHost POST_BUILD
      COMMAND ${CMAKE_COMMAND} -E make_directory "${_qa_runtime}"
      COMMAND ${CMAKE_COMMAND} -E copy_if_different "${ORBIS_QA_ACTIVATION_FILE}" "${_qa_runtime}/qa-activation.json"
      VERBATIM)
  endif()
endif()
if(APPLE)
  enable_language(OBJCXX)
  target_sources(OrbisHost PRIVATE src/MotionPreferences.mm src/HostRendering.mm)
  set_source_files_properties(src/HostRendering.mm PROPERTIES COMPILE_OPTIONS "-fobjc-arc")
  set_target_properties(OrbisHost PROPERTIES MACOSX_BUNDLE TRUE)
  if(NOT ORBIS_QA_BUILD)
    set_target_properties(OrbisHost PROPERTIES OUTPUT_NAME "Orbis Host"
      MACOSX_BUNDLE_GUI_IDENTIFIER "com.orbis.host" MACOSX_BUNDLE_BUNDLE_NAME "Orbis Host")
  endif()
  set_target_properties(OrbisHost PROPERTIES MACOSX_BUNDLE_BUNDLE_VERSION "${PROJECT_VERSION}" MACOSX_BUNDLE_SHORT_VERSION_STRING "${PROJECT_VERSION}")
  set_target_properties(OrbisHost PROPERTIES MACOSX_BUNDLE_ICON_FILE "orbis.icns")
  set_source_files_properties(src/assets/orbis.icns PROPERTIES MACOSX_PACKAGE_LOCATION "Resources")
  target_sources(OrbisHost PRIVATE src/assets/orbis.icns)
  qt_add_resources(OrbisHost macos_branding PREFIX "/" FILES src/assets/orbis-macos.png)
  target_link_libraries(OrbisHost PRIVATE "-framework Security" "-framework CoreFoundation" "-framework AppKit" "-framework Metal")
  set(_orbis_macos_deployment_target "${CMAKE_OSX_DEPLOYMENT_TARGET}")
  if(NOT _orbis_macos_deployment_target)
    set(_orbis_macos_deployment_target "12.0")
  endif()
  set(_orbis_helper_archs ${CMAKE_OSX_ARCHITECTURES})
  if(NOT _orbis_helper_archs)
    set(_orbis_helper_archs "${CMAKE_HOST_SYSTEM_PROCESSOR}")
  endif()
  find_program(ORBIS_SWIFTC_EXECUTABLE NAMES swiftc REQUIRED)
  set(_orbis_helper_swift_srcs
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/orbis-desktop-helper.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageDisplay.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageWindowManager.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageObserver.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageLauncher.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageInput.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageMenuBar.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StagePrivacyCover.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageCursor.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageVirtualMic.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageVirtualCamera.swift"
    "${CMAKE_CURRENT_SOURCE_DIR}/macos/stage/StageNotifications.swift")
  set(_orbis_helper_stage_dir "${CMAKE_CURRENT_BINARY_DIR}/helper-bin")
  set(_orbis_helper_staged "${_orbis_helper_stage_dir}/orbis-desktop-helper")
  list(LENGTH _orbis_helper_archs _orbis_helper_arch_count)
  if(_orbis_helper_arch_count GREATER 1)
    find_program(ORBIS_LIPO_EXECUTABLE NAMES lipo REQUIRED)
    set(_orbis_helper_slices "")
    foreach(_arch IN LISTS _orbis_helper_archs)
      set(_slice "${_orbis_helper_stage_dir}/orbis-desktop-helper-${_arch}")
      add_custom_command(
        OUTPUT "${_slice}"
        COMMAND ${CMAKE_COMMAND} -E make_directory "${_orbis_helper_stage_dir}"
        COMMAND "${ORBIS_SWIFTC_EXECUTABLE}" -O -swift-version 5
          -target "${_arch}-apple-macos${_orbis_macos_deployment_target}"
          ${_orbis_helper_swift_srcs} -o "${_slice}"
        DEPENDS ${_orbis_helper_swift_srcs}
        COMMENT "Compiling orbis-desktop-helper (${_arch})"
        VERBATIM)
      list(APPEND _orbis_helper_slices "${_slice}")
    endforeach()
    add_custom_command(
      OUTPUT "${_orbis_helper_staged}"
      COMMAND "${ORBIS_LIPO_EXECUTABLE}" -create ${_orbis_helper_slices} -output "${_orbis_helper_staged}"
      DEPENDS ${_orbis_helper_slices}
      COMMENT "Creating universal orbis-desktop-helper binary"
      VERBATIM)
  else()
    list(GET _orbis_helper_archs 0 _orbis_helper_arch)
    add_custom_command(
      OUTPUT "${_orbis_helper_staged}"
      COMMAND ${CMAKE_COMMAND} -E make_directory "${_orbis_helper_stage_dir}"
      COMMAND "${ORBIS_SWIFTC_EXECUTABLE}" -O -swift-version 5
        -target "${_orbis_helper_arch}-apple-macos${_orbis_macos_deployment_target}"
        ${_orbis_helper_swift_srcs} -o "${_orbis_helper_staged}"
      DEPENDS ${_orbis_helper_swift_srcs}
      COMMENT "Compiling orbis-desktop-helper (${_orbis_helper_arch})"
      VERBATIM)
  endif()
  add_custom_target(orbis-desktop-helper ALL DEPENDS "${_orbis_helper_staged}")
  add_dependencies(OrbisHost orbis-desktop-helper)
  set(_orbis_vmic_c "${CMAKE_CURRENT_SOURCE_DIR}/macos/virtual-mic/OrbisVirtualMic.c")
  set(_orbis_vmic_plist "${CMAKE_CURRENT_SOURCE_DIR}/macos/virtual-mic/Info.plist")
  set(_orbis_vmic_staged_dir "${_orbis_helper_stage_dir}/OrbisVirtualMic.driver/Contents")
  set(_orbis_vmic_staged_bin "${_orbis_vmic_staged_dir}/MacOS/OrbisVirtualMic")
  add_custom_command(
    OUTPUT "${_orbis_vmic_staged_bin}"
    COMMAND ${CMAKE_COMMAND} -E make_directory "${_orbis_vmic_staged_dir}/MacOS"
    COMMAND /usr/bin/clang -O2 -bundle
      -arch arm64 -arch x86_64
      -mmacosx-version-min=${_orbis_macos_deployment_target}
      -framework CoreFoundation -framework CoreAudio
      "${_orbis_vmic_c}" -o "${_orbis_vmic_staged_bin}"
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${_orbis_vmic_plist}" "${_orbis_vmic_staged_dir}/Info.plist"
    DEPENDS "${_orbis_vmic_c}" "${_orbis_vmic_plist}"
    COMMENT "Compiling universal OrbisVirtualMic.driver CoreAudio HAL plugin"
    VERBATIM)
  add_custom_target(orbis-virtual-mic-driver ALL DEPENDS "${_orbis_vmic_staged_bin}")
  add_dependencies(OrbisHost orbis-virtual-mic-driver)
  add_custom_command(TARGET OrbisHost POST_BUILD
    COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/MacOS"
    COMMAND ${CMAKE_COMMAND} -E copy_if_different "${_orbis_helper_staged}" "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/MacOS/orbis-desktop-helper"
    COMMAND /bin/chmod +x "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/MacOS/orbis-desktop-helper"
    COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/Resources/drivers"
    COMMAND ${CMAKE_COMMAND} -E copy_directory "${_orbis_helper_stage_dir}/OrbisVirtualMic.driver" "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/Resources/drivers/OrbisVirtualMic.driver"
    COMMAND /bin/sh -c "plist=\"$1\"; set_key() { /usr/libexec/PlistBuddy -c \"Set :$1 '$2'\" \"$plist\" 2>/dev/null || /usr/libexec/PlistBuddy -c \"Add :$1 string '$2'\" \"$plist\"; }; set_key NSAppleEventsUsageDescription 'Orbis opens agents in Terminal.'; set_key NSDesktopFolderUsageDescription 'Orbis accesses files in your Desktop folder for workspaces and MCP tools.'; set_key NSDownloadsFolderUsageDescription 'Orbis accesses files in your Downloads folder for workspaces and MCP tools.'; set_key NSDocumentsFolderUsageDescription 'Orbis accesses files in your Documents folder for workspaces and MCP tools.'; set_key NSRemovableVolumesUsageDescription 'Orbis accesses files on external drives for workspaces and MCP tools.'; set_key NSScreenCaptureUsageDescription 'Orbis captures your screen only during an authorized Remote Desktop session or MCP desktop tool request.'" -- "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/Info.plist"
    VERBATIM)
elseif(WIN32)
  add_executable(orbis-desktop-helper
    src/helper/orbis_desktop_helper_win.cpp
    src/helper/stage/stage_pinyin_win.cpp
    src/helper/stage/stage_driver_win.cpp
    src/helper/stage/stage_display_win.cpp
    src/helper/stage/stage_input_win.cpp
    src/helper/stage/stage_observer_win.cpp
    src/helper/stage/stage_audio_win.cpp
    src/helper/stage/stage_privacy_cover_win.cpp
    src/helper/stage/stage_mirror_hud_win.cpp
    src/helper/stage/stage_notifications_win.cpp
    src/helper/stage/stage_launcher_win.cpp
    src/helper/stage/stage_menubar_win.cpp
    src/helper/stage/stage_window_manager_win.cpp
    src/helper/stage/stage_self_test_win.cpp)
  target_include_directories(orbis-desktop-helper PRIVATE src/helper)
  target_link_libraries(orbis-desktop-helper PRIVATE
    d3d11 dxgi mfplat mfuuid mf ole32 oleaut32 uuid gdiplus gdi32 user32 shcore wtsapi32 advapi32 winmm
    crypt32 ncrypt setupapi cfgmgr32 newdev dwmapi shell32 imm32 windowscodecs)
  add_library(OrbisVirtualCamera SHARED
    win/virtual-camera/orbis_virtual_camera_dshow.cpp
    win/virtual-camera/orbis_virtual_camera_dshow.def)
  target_link_libraries(OrbisVirtualCamera PRIVATE
    strmiids ole32 oleaut32 uuid advapi32 winmm)
  if(MINGW)
    # InprocServer32 COM DLLs are loaded directly into third-party processes (Chrome, Zoom, Teams, OBS, regsvr32)
    # whose executable directory and PATH do not contain Orbis's bundled MinGW runtime DLLs.
    target_link_options(OrbisVirtualCamera PRIVATE -static -static-libgcc -static-libstdc++)
  endif()
  set_target_properties(OrbisVirtualCamera PROPERTIES
    PREFIX ""
    OUTPUT_NAME "OrbisVirtualCamera"
    RUNTIME_OUTPUT_DIRECTORY "$<TARGET_FILE_DIR:orbis-desktop-helper>")
  add_dependencies(OrbisHost OrbisVirtualCamera)
  set(ORBIS_WIN_DRIVER_COMMANDS)
  if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/drivers/sudovda/SudoVDA.inf")
    list(APPEND ORBIS_WIN_DRIVER_COMMANDS
      COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:orbis-desktop-helper>/drivers/sudovda"
      COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_CURRENT_SOURCE_DIR}/drivers/sudovda" "$<TARGET_FILE_DIR:orbis-desktop-helper>/drivers/sudovda")
  endif()
  if(EXISTS "${CMAKE_CURRENT_SOURCE_DIR}/drivers/vbcable/vbMmeCable64_win10.inf")
    list(APPEND ORBIS_WIN_DRIVER_COMMANDS
      COMMAND ${CMAKE_COMMAND} -E make_directory "$<TARGET_FILE_DIR:orbis-desktop-helper>/drivers/vbcable"
      COMMAND ${CMAKE_COMMAND} -E copy_directory "${CMAKE_CURRENT_SOURCE_DIR}/drivers/vbcable" "$<TARGET_FILE_DIR:orbis-desktop-helper>/drivers/vbcable")
  endif()
  if(ORBIS_WIN_DRIVER_COMMANDS)
    add_custom_target(orbis-stage-drivers ALL
      ${ORBIS_WIN_DRIVER_COMMANDS}
      VERBATIM)
    add_dependencies(orbis-stage-drivers orbis-desktop-helper)
    add_dependencies(OrbisHost orbis-stage-drivers)
  endif()
endif()
set_source_files_properties(src/qml/Main.qml PROPERTIES QT_RESOURCE_ALIAS Main.qml)
set_source_files_properties(src/qml/Card.qml PROPERTIES QT_RESOURCE_ALIAS Card.qml)
set_source_files_properties(src/qml/ActionButton.qml PROPERTIES QT_RESOURCE_ALIAS ActionButton.qml)
set_source_files_properties(src/qml/DiagnosticLogView.qml PROPERTIES QT_RESOURCE_ALIAS DiagnosticLogView.qml)
set_source_files_properties(src/qml/ResourceManagerView.qml PROPERTIES QT_RESOURCE_ALIAS ResourceManagerView.qml)
set_source_files_properties(src/qml/ProviderFlow.js PROPERTIES QT_RESOURCE_ALIAS ProviderFlow.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/MotionText.qml PROPERTIES QT_RESOURCE_ALIAS MotionText.qml)
set_source_files_properties(src/qml/Motion.js PROPERTIES QT_RESOURCE_ALIAS Motion.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/Theme.qml PROPERTIES QT_QML_SINGLETON_TYPE TRUE QT_RESOURCE_ALIAS Theme.qml)
set_source_files_properties(src/qml/Surface.qml PROPERTIES QT_RESOURCE_ALIAS Surface.qml)
set_source_files_properties(src/qml/StatusDot.qml PROPERTIES QT_RESOURCE_ALIAS StatusDot.qml)
set_source_files_properties(src/qml/StatusLabel.qml PROPERTIES QT_RESOURCE_ALIAS StatusLabel.qml)
set_source_files_properties(src/qml/ThemePreview.qml PROPERTIES QT_RESOURCE_ALIAS ThemePreview.qml)
set_source_files_properties(src/qml/SymbolIcon.qml PROPERTIES QT_RESOURCE_ALIAS SymbolIcon.qml)
set_source_files_properties(src/qml/Symbols.js PROPERTIES QT_RESOURCE_ALIAS Symbols.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/AgentLatch.qml PROPERTIES QT_RESOURCE_ALIAS AgentLatch.qml)
set_source_files_properties(src/qml/AgentMark.qml PROPERTIES QT_RESOURCE_ALIAS AgentMark.qml)
set_source_files_properties(src/qml/AgentMarks.js PROPERTIES QT_RESOURCE_ALIAS AgentMarks.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/AgentCatalog.js PROPERTIES QT_RESOURCE_ALIAS AgentCatalog.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/BotAvatarCatalog.js PROPERTIES QT_RESOURCE_ALIAS BotAvatarCatalog.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/ExtensionsPane.qml PROPERTIES QT_RESOURCE_ALIAS ExtensionsPane.qml)
set_source_files_properties(src/qml/BotWorkbench.js PROPERTIES QT_RESOURCE_ALIAS BotWorkbench.js QT_QML_SKIP_QMLDIR_ENTRY TRUE)
set_source_files_properties(src/qml/OrbisBotPane.qml PROPERTIES QT_RESOURCE_ALIAS OrbisBotPane.qml)
set_source_files_properties(src/qml/OrbisBotAvatar.qml PROPERTIES QT_RESOURCE_ALIAS OrbisBotAvatar.qml)
set_source_files_properties(src/qml/OrbisBotCollabCanvas.qml PROPERTIES QT_RESOURCE_ALIAS OrbisBotCollabCanvas.qml)
set_source_files_properties(src/qml/BotConnectorsSection.qml PROPERTIES QT_RESOURCE_ALIAS BotConnectorsSection.qml)
set_source_files_properties(src/qml/TokenUsagePane.qml PROPERTIES QT_RESOURCE_ALIAS TokenUsagePane.qml)
set_source_files_properties(src/qml/AccountSwitcherDock.qml PROPERTIES QT_RESOURCE_ALIAS AccountSwitcherDock.qml)
set(_orbis_host_qml_files
  src/qml/StatusDot.qml src/qml/StatusLabel.qml src/qml/ThemePreview.qml src/qml/Theme.qml src/qml/Surface.qml
  src/qml/SymbolIcon.qml src/qml/Symbols.js src/qml/AgentMark.qml src/qml/AgentLatch.qml
  src/qml/AgentMarks.js src/qml/AgentCatalog.js src/qml/BotAvatarCatalog.js src/qml/BotWorkbench.js src/qml/MotionText.qml src/qml/Motion.js src/qml/Main.qml src/qml/ExtensionsPane.qml src/qml/OrbisBotPane.qml src/qml/OrbisBotAvatar.qml src/qml/OrbisBotCollabCanvas.qml src/qml/BotConnectorsSection.qml src/qml/TokenUsagePane.qml src/qml/AccountSwitcherDock.qml
  src/qml/Card.qml src/qml/ActionButton.qml src/qml/DiagnosticLogView.qml src/qml/ResourceManagerView.qml src/qml/ProviderFlow.js)
qt_add_qml_module(OrbisHost URI Orbis.Host VERSION 1.0 QML_FILES ${_orbis_host_qml_files} SOURCES src/NeuSurface.cpp src/NeuSurface.h)
qt_add_resources(OrbisHost branding PREFIX "/" FILES src/assets/orbis.png)
set(agent_mark_dir src/assets/agents)
set(agent_mark_files ${agent_mark_dir}/kimi-code.svg ${agent_mark_dir}/opencode-light.svg
                     ${agent_mark_dir}/opencode-dark.svg ${agent_mark_dir}/hermes-light.svg ${agent_mark_dir}/hermes-dark.svg)
qt_add_resources(OrbisHost agent_marks PREFIX "/agent-marks" BASE ${agent_mark_dir} FILES ${agent_mark_files})
set(bot_avatar_dir src/assets/bot-avatars)
set(bot_avatar_files
  ${bot_avatar_dir}/bot-icon.png
  ${bot_avatar_dir}/mochi.png ${bot_avatar_dir}/pixel.png ${bot_avatar_dir}/rocket.png ${bot_avatar_dir}/loupe.png
  ${bot_avatar_dir}/boba.png ${bot_avatar_dir}/cloud.png ${bot_avatar_dir}/pebble.png ${bot_avatar_dir}/sprout.png
  ${bot_avatar_dir}/bot-icon.gif
  ${bot_avatar_dir}/mochi.gif ${bot_avatar_dir}/pixel.gif ${bot_avatar_dir}/rocket.gif ${bot_avatar_dir}/loupe.gif
  ${bot_avatar_dir}/boba.gif ${bot_avatar_dir}/cloud.gif ${bot_avatar_dir}/pebble.gif ${bot_avatar_dir}/sprout.gif)
qt_add_resources(OrbisHost bot_avatars PREFIX "/bot-avatars" BASE ${bot_avatar_dir} FILES ${bot_avatar_files})
target_compile_definitions(OrbisHost PRIVATE ORBIS_DEFAULT_RELAY="${ORBIS_DEFAULT_RELAY}")
target_link_libraries(OrbisHost PRIVATE orbis-host-controller Qt6::Quick Qt6::QuickControls2)
target_include_directories(OrbisHost PRIVATE src)
if(BUILD_TESTING)
  find_package(Qt6 REQUIRED COMPONENTS Test)
  target_link_libraries(OrbisHost PRIVATE Qt6::Test)
  target_compile_definitions(OrbisHost PRIVATE ORBIS_SMOKE_INTERACTION)

  qt_add_library(orbis-neu-surface STATIC src/NeuSurface.cpp src/NeuSurface.h)
  target_include_directories(orbis-neu-surface PUBLIC src)
  target_link_libraries(orbis-neu-surface PUBLIC Qt6::Quick PRIVATE Qt6::Concurrent)

  if(ORBIS_QA_BUILD)
    qt_add_library(orbis-host-controller-standard STATIC
      src/HostController.cpp src/HostController.h src/TrayResourceMenu.cpp src/TrayResourceMenu.h
      src/MacDesktopPermissions.h
      $<$<PLATFORM_ID:Darwin>:src/FolderPickerMac.mm>
      $<$<PLATFORM_ID:Darwin>:src/MacDesktopPermissions.mm>)
    target_include_directories(orbis-host-controller-standard PUBLIC src)
    target_compile_definitions(orbis-host-controller-standard PUBLIC
      ORBIS_DEFAULT_RELAY="${ORBIS_DEFAULT_RELAY}" ORBIS_SMOKE_INTERACTION)
    target_link_libraries(orbis-host-controller-standard PUBLIC
      orbis-host-support Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::Concurrent
      $<$<PLATFORM_ID:Windows>:shell32 ole32>)
    if(APPLE)
      target_link_libraries(orbis-host-controller-standard PUBLIC "-framework AppKit" "-framework ApplicationServices" "-framework CoreGraphics")
    endif()
    set(_standard_controller orbis-host-controller-standard)
    set(_qa_controller orbis-host-controller)
  else()
    qt_add_library(orbis-host-controller-qa STATIC
      src/HostController.cpp src/HostController.h src/TrayResourceMenu.cpp src/TrayResourceMenu.h
      src/MacDesktopPermissions.h
      $<$<PLATFORM_ID:Darwin>:src/FolderPickerMac.mm>
      $<$<PLATFORM_ID:Darwin>:src/MacDesktopPermissions.mm>)
    target_include_directories(orbis-host-controller-qa PUBLIC src)
    target_compile_definitions(orbis-host-controller-qa PUBLIC
      ORBIS_QA_BUILD=1 ORBIS_DEFAULT_RELAY="${ORBIS_DEFAULT_RELAY}")
    target_link_libraries(orbis-host-controller-qa PUBLIC
      orbis-host-support Qt6::Core Qt6::Gui Qt6::Widgets Qt6::Network Qt6::Concurrent
      $<$<PLATFORM_ID:Windows>:shell32 ole32>)
    if(APPLE)
      target_link_libraries(orbis-host-controller-qa PUBLIC "-framework AppKit" "-framework ApplicationServices" "-framework CoreGraphics")
    endif()
    set(_standard_controller orbis-host-controller)
    set(_qa_controller orbis-host-controller-qa)
  endif()

  qt_add_executable(startup-settings-test src/tests/StartupSettingsTest.cpp)
  target_link_libraries(startup-settings-test PRIVATE orbis-host-support Qt6::Test)
  add_test(NAME startup-settings COMMAND startup-settings-test)

  qt_add_executable(credential-store-test src/tests/CredentialStoreTest.cpp)
  target_link_libraries(credential-store-test PRIVATE orbis-host-support Qt6::Test)
  add_test(NAME credential-store COMMAND credential-store-test)

  qt_add_executable(host-activation-test src/tests/HostActivationTest.cpp)
  target_link_libraries(host-activation-test PRIVATE ${_standard_controller} Qt6::Test)
  add_test(NAME host-activation COMMAND host-activation-test -o -,txt)

  qt_add_executable(mac-desktop-permissions-test src/tests/MacDesktopPermissionsTest.cpp)
  target_link_libraries(mac-desktop-permissions-test PRIVATE ${_standard_controller} Qt6::Test)
  add_test(NAME mac-desktop-permissions COMMAND mac-desktop-permissions-test -o -,txt)

  qt_add_executable(host-qa-activation-test src/tests/HostQaActivationTest.cpp)
  target_link_libraries(host-qa-activation-test PRIVATE ${_qa_controller} Qt6::Test)
  add_test(NAME host-qa-activation COMMAND host-qa-activation-test -o -,txt)

  qt_add_executable(host-exit-test src/tests/HostExitTest.cpp)
  target_link_libraries(host-exit-test PRIVATE ${_standard_controller} Qt6::Quick Qt6::Test)
  target_compile_definitions(host-exit-test PRIVATE ORBIS_MAIN_QML="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/Main.qml")
  add_test(NAME host-exit COMMAND host-exit-test -o -,txt)

  qt_add_executable(installer-update-test src/tests/InstallerUpdateTest.cpp)
  target_link_libraries(installer-update-test PRIVATE Qt6::Core Qt6::Network Qt6::Test)
  target_compile_definitions(installer-update-test PRIVATE ORBIS_HOST_EXECUTABLE="$<TARGET_FILE:OrbisHost>")
  add_dependencies(installer-update-test OrbisHost)
  if(WIN32)
    add_test(NAME installer-update COMMAND installer-update-test -o installer-update.txt,txt)
  else()
    add_test(NAME installer-update COMMAND installer-update-test -o -,txt)
  endif()

  qt_add_executable(host-live-change-test src/tests/HostLiveChangeTest.cpp)
  target_link_libraries(host-live-change-test PRIVATE ${_standard_controller} Qt6::Test)
  add_test(NAME host-live-change COMMAND host-live-change-test -o -,txt)

  qt_add_executable(neu-surface-test src/tests/NeuSurfaceTest.cpp)
  target_link_libraries(neu-surface-test PRIVATE orbis-neu-surface Qt6::Test)
  add_test(NAME neu-surface COMMAND neu-surface-test)

  qt_add_executable(diagnostic-log-test src/tests/DiagnosticLogTest.cpp)
  target_link_libraries(diagnostic-log-test PRIVATE orbis-host-support orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  # The production module's qmldir resolves its singleton from this resource URL.
  qt_add_resources(diagnostic-log-test diagnostic_log_theme PREFIX "/qt/qml/Orbis/Host" FILES src/qml/Theme.qml src/qml/AgentCatalog.js)
  target_compile_definitions(diagnostic-log-test PRIVATE ORBIS_LOG_VIEW="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/DiagnosticLogView.qml")
  add_test(NAME diagnostic-log COMMAND diagnostic-log-test -o diagnostic-log.txt,txt)

  qt_add_executable(motion-text-test src/tests/MotionTextTest.cpp)
  target_link_libraries(motion-text-test PRIVATE Qt6::Quick Qt6::Test)
  target_compile_definitions(motion-text-test PRIVATE ORBIS_MOTION_TEXT_QML="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/MotionText.qml")
  add_test(NAME motion-text COMMAND motion-text-test -o -,txt)

  set_source_files_properties("${CMAKE_CURRENT_BINARY_DIR}/Orbis/Host/qmldir" PROPERTIES QT_RESOURCE_ALIAS qmldir)
  qt_add_executable(action-button-test src/tests/ActionButtonTest.cpp)
  add_dependencies(action-button-test OrbisHost)
  target_link_libraries(action-button-test PRIVATE orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  qt_add_resources(action-button-test action_button_qml PREFIX "/qt/qml/Orbis/Host" FILES "${CMAKE_CURRENT_BINARY_DIR}/Orbis/Host/qmldir" src/qml/Theme.qml src/qml/AgentCatalog.js src/qml/Surface.qml src/qml/AgentMark.qml src/qml/AgentMarks.js src/qml/SymbolIcon.qml src/qml/Symbols.js src/qml/MotionText.qml src/qml/Motion.js)
  qt_add_resources(action-button-test test_agent_marks PREFIX "/agent-marks" BASE ${agent_mark_dir} FILES ${agent_mark_files})
  target_compile_definitions(action-button-test PRIVATE ORBIS_ACTION_BUTTON_QML="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/ActionButton.qml")
  add_test(NAME action-button COMMAND action-button-test -o -,txt)

  qt_add_executable(provider-model-test src/tests/ProviderModelTest.cpp)
  target_link_libraries(provider-model-test PRIVATE Qt6::Quick Qt6::Test)
  target_compile_definitions(provider-model-test PRIVATE ORBIS_MAIN_QML="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/Main.qml")
  add_test(NAME provider-model COMMAND provider-model-test -o -,txt)

  qt_add_executable(registration-input-test src/tests/RegistrationInputTest.cpp)
  target_link_libraries(registration-input-test PRIVATE Qt6::QuickControls2 Qt6::Test)
  target_compile_definitions(registration-input-test PRIVATE ORBIS_MAIN_QML="${CMAKE_CURRENT_SOURCE_DIR}/src/qml/Main.qml")
  add_test(NAME registration-input COMMAND registration-input-test -o -,txt)

  # Compile the full QML/branding/mark resource tables once as OBJECT code so static
  # resource initializers are never dead-stripped from either full-UI test binary.
  qt_add_library(orbis-test-host-qml OBJECT)
  add_dependencies(orbis-test-host-qml OrbisHost)
  target_link_libraries(orbis-test-host-qml PRIVATE Qt6::Core)
  qt_add_resources(orbis-test-host-qml shared_test_qml PREFIX "/qt/qml/Orbis/Host" FILES "${CMAKE_CURRENT_BINARY_DIR}/Orbis/Host/qmldir" ${_orbis_host_qml_files})
  qt_add_resources(orbis-test-host-qml shared_test_branding PREFIX "/" FILES src/assets/orbis.png)
  qt_add_resources(orbis-test-host-qml shared_test_marks PREFIX "/agent-marks" BASE ${agent_mark_dir} FILES ${agent_mark_files})
  qt_add_resources(orbis-test-host-qml shared_test_bot_avatars PREFIX "/bot-avatars" BASE ${bot_avatar_dir} FILES ${bot_avatar_files})

  qt_add_executable(overview-row-hover-test src/tests/OverviewRowHoverTest.cpp)
  target_link_libraries(overview-row-hover-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  if(WIN32)
    # The GUI subsystem can leave stdout empty under CTest on Windows.
    add_test(NAME overview-row-hover COMMAND overview-row-hover-test -o overview-row-hover.txt,txt)
  else()
    add_test(NAME overview-row-hover COMMAND overview-row-hover-test -o -,txt)
  endif()

  qt_add_executable(mobile-download-layout-test src/tests/MobileDownloadLayoutTest.cpp)
  target_link_libraries(mobile-download-layout-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  add_test(NAME mobile-download-layout COMMAND mobile-download-layout-test -o -,txt)

  qt_add_executable(github-star-test src/tests/GitHubStarTest.cpp)
  target_link_libraries(github-star-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  add_test(NAME github-star COMMAND github-star-test -o -,txt)

  qt_add_executable(host-update-prompt-test src/tests/HostUpdatePromptTest.cpp)
  target_link_libraries(host-update-prompt-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  add_test(NAME host-update-prompt COMMAND host-update-prompt-test -o -,txt)

  cmake_path(GET CMAKE_CURRENT_SOURCE_DIR PARENT_PATH _orbis_packages_dir)
  cmake_path(GET _orbis_packages_dir PARENT_PATH _orbis_repo_root)

  qt_add_executable(orbis-bot-desktop-test src/tests/OrbisBotDesktopTest.cpp)
  target_link_libraries(orbis-bot-desktop-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  target_compile_definitions(orbis-bot-desktop-test PRIVATE ORBIS_DEFAULT_WORKTREE_ROOT="${_orbis_repo_root}")
  if(WIN32)
    add_test(NAME orbis-bot-desktop COMMAND orbis-bot-desktop-test -o orbis-bot-desktop.txt,txt)
  else()
    add_test(NAME orbis-bot-desktop COMMAND orbis-bot-desktop-test -o -,txt)
  endif()
  set_tests_properties(orbis-bot-desktop PROPERTIES ENVIRONMENT "ORBIS_WORKTREE_ROOT=${_orbis_repo_root}")

  qt_add_executable(token-usage-desktop-test src/tests/TokenUsageDesktopTest.cpp)
  target_link_libraries(token-usage-desktop-test PRIVATE orbis-test-host-qml ${_standard_controller} orbis-neu-surface Qt6::QuickControls2 Qt6::Test)
  target_compile_definitions(token-usage-desktop-test PRIVATE ORBIS_DEFAULT_WORKTREE_ROOT="${_orbis_repo_root}")
  if(WIN32)
    add_test(NAME token-usage-desktop COMMAND token-usage-desktop-test -o token-usage-desktop.txt,txt)
  else()
    add_test(NAME token-usage-desktop COMMAND token-usage-desktop-test -o -,txt)
  endif()
  set_tests_properties(token-usage-desktop PROPERTIES ENVIRONMENT "ORBIS_WORKTREE_ROOT=${_orbis_repo_root}")

  qt_add_executable(tray-resource-menu-test src/tests/TrayResourceMenuTest.cpp)
  target_link_libraries(tray-resource-menu-test PRIVATE ${_standard_controller} Qt6::Test)
  add_test(NAME tray-resource-menu COMMAND tray-resource-menu-test -o -,txt)

  if(APPLE)
    add_test(NAME desktop-helper-encode
      COMMAND "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/MacOS/orbis-desktop-helper" --self-test-encode)
    add_test(NAME desktop-helper-stage
      COMMAND "$<TARGET_BUNDLE_CONTENT_DIR:OrbisHost>/MacOS/orbis-desktop-helper" --self-test-stage)
  elseif(WIN32)
    add_test(NAME desktop-helper-encode
      COMMAND $<TARGET_FILE:orbis-desktop-helper> --self-test-encode)
  endif()

  # Serialize windowed Quick tests so parallel CTest workers never contend for hover/focus.
  set_tests_properties(
    host-exit installer-update diagnostic-log motion-text action-button
    provider-model registration-input overview-row-hover mobile-download-layout
    github-star host-update-prompt orbis-bot-desktop token-usage-desktop
    PROPERTIES RESOURCE_LOCK gui_window)
endif()
