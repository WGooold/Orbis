# Third-party notices

Orbis original source code is available under the MIT license in [LICENSE](LICENSE).
Dependencies, toolchains and third-party artwork keep their own licenses.

- Windows distribution: [Qt, MinGW, Node.js, SudoVDA virtual display driver and native dependency notices](packages/windows-host/THIRD-PARTY-NOTICES.md). Bundles include upstream licenses and an exact dependency inventory.
- Host provider presets and native configuration: Provider presets, native provider configuration behavior, and Claude/Codex subscription quota and credential conventions in `packages/host` are adapted from [CC Switch](https://github.com/farion1231/cc-switch) (revisions `f8788719`, `4ed071500b07ba5801be84c96ddb4e03bdf48a2d`, and `fa4a237`), Copyright (c) 2025 Jason Young, under the MIT license (also detailed in [Windows Host notices](packages/windows-host/THIRD-PARTY-NOTICES.md)).
- Agent icons: [Android source attribution](android/docs/agent-icons.md), with bundled notices for [Android](android/app/src/main/assets/agent-icon-notices.txt), [iOS](ios/Orbis/AGENT-ICON-NOTICES.txt), [Host](packages/windows-host/THIRD-PARTY-NOTICES.md) and the [website](packages/relay/src/web/promo/agents/NOTICES.txt).
- Android English UI typeface: [Inter](https://github.com/rsms/inter) v4.1 (`inter_regular.ttf`, `inter_medium.ttf`, `inter_semibold.ttf`), Copyright (c) 2020 The Inter Project Authors, under the SIL Open Font License 1.1 ([bundled license](android/app/src/main/assets/inter-ofl-license.txt)).
- Android dependencies are declared in `android/app/build.gradle.kts`; the Gradle wrapper is provided by Gradle under Apache-2.0.
- JavaScript versions and sources are locked in `package-lock.json`; each package retains its upstream license. Packaging does not relicense those dependencies.
- Third-party agent names and marks identify the corresponding products. This project is independently maintained and claims no endorsement, partnership or authorization from their owners.

Redistributions must preserve this file, the Orbis MIT license and the applicable dependency notices. Qt shared libraries remain replaceable; see the Windows build instructions for rebuilding and relinking the application.
