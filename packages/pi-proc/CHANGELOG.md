# Changelog

## [1.5.1](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.5.0...pi-proc-v1.5.1) (2026-12-24)


### Bug Fixes

* **pi-proc:** distinguish stopped runs from failures ([#366](https://github.com/robhowley/pi-userland/issues/366)) ([e8ad0f7](https://github.com/robhowley/pi-userland/commit/e8ad0f76218c7f39afbb6e7f9f3b3c3f80708fbd))
* **pi-proc:** hide /proc warnings when launches disable all extensions ([#364](https://github.com/robhowley/pi-userland/issues/364)) ([aa7336b](https://github.com/robhowley/pi-userland/commit/aa7336b16d9996be98c08e1cef46538d15590408))

## [1.5.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.4.0...pi-proc-v1.5.0) (2026-12-15)


### Features

* **pi-proc:** add managed run deadlines ([#328](https://github.com/robhowley/pi-userland/issues/328)) ([c343a46](https://github.com/robhowley/pi-userland/commit/c343a46047d2bd2bc3be7ba429b281c65c184487))
* **pi-proc:** add opt-in session forks ([#332](https://github.com/robhowley/pi-userland/issues/332)) ([a1a821e](https://github.com/robhowley/pi-userland/commit/a1a821e1a4cd5644d70df1e3a692162d1b6ea9ec))
* **pi-proc:** show more runs in tall terminals ([#324](https://github.com/robhowley/pi-userland/issues/324)) ([387a8a2](https://github.com/robhowley/pi-userland/commit/387a8a26a560f51a552e29e07e9c88355b5b6f01))
* **pi-proc:** show resume requests in /proc ls ([#325](https://github.com/robhowley/pi-userland/issues/325)) ([ed266d6](https://github.com/robhowley/pi-userland/commit/ed266d6ba9a451ae8760671303ccb35be3158796))
* **pi-proc:** stop selected runs from the ledger ([#331](https://github.com/robhowley/pi-userland/issues/331)) ([35c787a](https://github.com/robhowley/pi-userland/commit/35c787a8917a31ab559b718d8075044741dac31f))


### Bug Fixes

* **pi-proc:** clarify how Pi processes power subagents and background tasks ([#333](https://github.com/robhowley/pi-userland/issues/333)) ([d07bf03](https://github.com/robhowley/pi-userland/commit/d07bf036f9b017496a8af2a627b2dada7e0b900d))

## [1.4.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.3.1...pi-proc-v1.4.0) (2026-12-11)


### Features

* **pi-proc:** return native structured results in Code Mode ([#317](https://github.com/robhowley/pi-userland/issues/317)) ([dd635eb](https://github.com/robhowley/pi-userland/commit/dd635eb281bbe909efc7182ccc567801e8e044e1))
* **pi-proc:** show live descendant runs ([#319](https://github.com/robhowley/pi-userland/issues/319)) ([db9ceb3](https://github.com/robhowley/pi-userland/commit/db9ceb31edca45f618200aa9a8e5f6a8206f5389))


### Bug Fixes

* **pi-proc:** polish process list rows and height ([#323](https://github.com/robhowley/pi-userland/issues/323)) ([d50758f](https://github.com/robhowley/pi-userland/commit/d50758ff0000bc438d31aa323f2398a77546a609))
* **pi-proc:** polish the /proc ls overlay ([#320](https://github.com/robhowley/pi-userland/issues/320)) ([cb97bf2](https://github.com/robhowley/pi-userland/commit/cb97bf211bd9ab83f387ce6cdbd4d3bae3784feb))


### Code Refactoring

* **pi-proc:** replace process metadata with a SQLite ledger ([#321](https://github.com/robhowley/pi-userland/issues/321)) ([709f83f](https://github.com/robhowley/pi-userland/commit/709f83fbe528f823846c7eb334e5a1708d098bce))

## [1.3.1](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.3.0...pi-proc-v1.3.1) (2026-12-09)


### Bug Fixes

* **pi-proc:** show async workers in the README ([#315](https://github.com/robhowley/pi-userland/issues/315)) ([65318ea](https://github.com/robhowley/pi-userland/commit/65318ea58a10354db4afd568809a39df6b69389f))
* **pi-proc:** show orchestration workflows in the README ([#313](https://github.com/robhowley/pi-userland/issues/313)) ([9b71a25](https://github.com/robhowley/pi-userland/commit/9b71a259e9b90094a18abad476a48b4e299d730c))

## [1.3.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.2.0...pi-proc-v1.3.0) (2026-12-08)


### Features

* **pi-proc:** link logs from async launch cards ([#311](https://github.com/robhowley/pi-userland/issues/311)) ([ba86f19](https://github.com/robhowley/pi-userland/commit/ba86f19d40ff5bc7a5c7f195516283c360bd34e3))

## [1.2.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.1.0...pi-proc-v1.2.0) (2026-12-08)


### Features

* **pi-proc:** show live progress in wait cards ([#304](https://github.com/robhowley/pi-userland/issues/304)) ([4d21c5f](https://github.com/robhowley/pi-userland/commit/4d21c5fd9449f457f8e1c74bcfcec813dc83be5e))

## [1.1.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v1.0.0...pi-proc-v1.1.0) (2026-12-04)


### Features

* **pi-proc:** add identity-checked process stop ([#265](https://github.com/robhowley/pi-userland/issues/265)) ([253ed9f](https://github.com/robhowley/pi-userland/commit/253ed9fd1edf90bd87621493bc211ec411781867))
* **pi-proc:** expand active wait cards with run details ([#279](https://github.com/robhowley/pi-userland/issues/279)) ([c71ed2e](https://github.com/robhowley/pi-userland/commit/c71ed2e63835690534317695a4850414d7bc1c37))


### Bug Fixes

* **pi-proc:** load symlinked agent definitions ([#271](https://github.com/robhowley/pi-userland/issues/271)) ([3485c95](https://github.com/robhowley/pi-userland/commit/3485c9539a8ff86429607eb0e51c5f92451658e5))
* **pi-proc:** suppress stale worker completion turns ([#274](https://github.com/robhowley/pi-userland/issues/274)) ([b70d5dd](https://github.com/robhowley/pi-userland/commit/b70d5dd079e287a2e43485c633464baab242e0b2))


### Performance Improvements

* **pi-proc:** reclaim inactive session lock pointers ([#264](https://github.com/robhowley/pi-userland/issues/264)) ([28ad4bd](https://github.com/robhowley/pi-userland/commit/28ad4bd54db92efc494c1cb3a740f3df1b8b1275))

## [1.0.0](https://github.com/robhowley/pi-userland/compare/pi-proc-v0.1.0...pi-proc-v1.0.0) (2026-12-01)


### ⚠ BREAKING CHANGES

* **pi-proc:** add Pi process runner ([#252](https://github.com/robhowley/pi-userland/issues/252))

### Features

* **pi-proc:** add Pi process runner ([#252](https://github.com/robhowley/pi-userland/issues/252)) ([e917a0e](https://github.com/robhowley/pi-userland/commit/e917a0eff8fb7435d3221a9d1e24f4cd7742d443))
