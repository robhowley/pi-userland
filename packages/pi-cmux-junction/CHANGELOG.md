# Changelog

## [1.1.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v1.0.0...pi-cmux-junction-v1.1.0) (2026-12-08)


### Features

* **pi-cmux-junction:** show dialog titles in the Needs input pill ([#294](https://github.com/robhowley/pi-userland/issues/294)) ([013d5d5](https://github.com/robhowley/pi-userland/commit/013d5d565c48b319266120b600a11920e8a829ae))


### Bug Fixes

* **pi-cmux-junction:** replace native builds atomically ([#303](https://github.com/robhowley/pi-userland/issues/303)) ([18fcbe0](https://github.com/robhowley/pi-userland/commit/18fcbe07aba893645a903c1643a05e272779120b))

## [1.0.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.5.0...pi-cmux-junction-v1.0.0) (2026-12-04)


### ⚠ BREAKING CHANGES

* **pi-cmux-junction:** split status and notification events ([#280](https://github.com/robhowley/pi-userland/issues/280))
* **pi-cmux-junction:** remove custom dashboard output ([#269](https://github.com/robhowley/pi-userland/issues/269))

### Features

* **pi-cmux-junction:** publish producer updates as native statuses ([#273](https://github.com/robhowley/pi-userland/issues/273)) ([00b4883](https://github.com/robhowley/pi-userland/commit/00b488359bb891c312983ba314df9a30f10c0230))
* **pi-cmux-junction:** split status and notification events ([#280](https://github.com/robhowley/pi-userland/issues/280)) ([1ff2827](https://github.com/robhowley/pi-userland/commit/1ff2827b85d9709a516aa8c842e1db31a694f048))


### Bug Fixes

* **pi-cmux-junction:** enable public npm releases ([#287](https://github.com/robhowley/pi-userland/issues/287)) ([73b921b](https://github.com/robhowley/pi-userland/commit/73b921bbdca71f42c2e60290acb233c1b1e2a7d2))
* **root:** skip npm publishing for private packages ([#281](https://github.com/robhowley/pi-userland/issues/281)) ([bfffade](https://github.com/robhowley/pi-userland/commit/bfffaded94dfbc0158e1e15179f1e97ad37b7cbb))


### Performance Improvements

* **pi-cmux-junction:** replace workspace coordinator with Rust ([#261](https://github.com/robhowley/pi-userland/issues/261)) ([eb2b3c7](https://github.com/robhowley/pi-userland/commit/eb2b3c70fa3e14324a2deac9cb505ff221934152))


### Code Refactoring

* **pi-cmux-junction:** remove custom dashboard output ([#269](https://github.com/robhowley/pi-userland/issues/269)) ([70e46b8](https://github.com/robhowley/pi-userland/commit/70e46b87514b05f3b235ad8f2f98940c647df9cd))

## [0.5.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.4.1...pi-cmux-junction-v0.5.0) (2026-10-07)


### Features

* **pi-cmux-junction:** add presentation transport and J1 projection ([#209](https://github.com/robhowley/pi-userland/issues/209)) ([7e9ada6](https://github.com/robhowley/pi-userland/commit/7e9ada6a62fa16fd7a6b059bfc630e2b1ff436a5))
* **pi-cmux-junction:** add producer view ingestion ([#187](https://github.com/robhowley/pi-userland/issues/187)) ([bca8657](https://github.com/robhowley/pi-userland/commit/bca86575ecb61067ef950cc60e998d6ff22a5049))
* **pi-cmux-junction:** add tab placement ([#206](https://github.com/robhowley/pi-userland/issues/206)) ([22cb92d](https://github.com/robhowley/pi-userland/commit/22cb92d3a79e36b0c96eb79b502f7129fae893ad))


### Bug Fixes

* **pi-cmux-junction:** disable managed restore ([#208](https://github.com/robhowley/pi-userland/issues/208)) ([ccd8406](https://github.com/robhowley/pi-userland/commit/ccd840693b97defea838c6cb003654ce2d17a81a))

## [0.4.1](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.4.0...pi-cmux-junction-v0.4.1) (2026-09-10)


### Bug Fixes

* **pi-cmux-junction:** keep live state assertions current ([#203](https://github.com/robhowley/pi-userland/issues/203)) ([981e3f9](https://github.com/robhowley/pi-userland/commit/981e3f9578c62d3f9ab30422a1e2b5beb6e5f3af))

## [0.4.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.3.1...pi-cmux-junction-v0.4.0) (2026-09-09)


### Features

* **pi-cmux-junction:** add cmux session restore ([#199](https://github.com/robhowley/pi-userland/issues/199)) ([b822679](https://github.com/robhowley/pi-userland/commit/b822679016d9e25977c8429be6e9f87954912540))

## [0.3.1](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.3.0...pi-cmux-junction-v0.3.1) (2026-09-01)


### Bug Fixes

* **pi-cmux-junction:** show help for bare junction command ([#188](https://github.com/robhowley/pi-userland/issues/188)) ([0c2ac3f](https://github.com/robhowley/pi-userland/commit/0c2ac3f4b3835c5c012bf7f10dc155b26dd44b02))

## [0.3.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.2.1...pi-cmux-junction-v0.3.0) (2026-08-24)


### Features

* **pi-cmux-junction:** add existing local branch checkout ([#186](https://github.com/robhowley/pi-userland/issues/186)) ([4ebd181](https://github.com/robhowley/pi-userland/commit/4ebd1815767a9958652dfec93095876213eb3a5b))
* **pi-cmux-junction:** add explicit worktree base ([#184](https://github.com/robhowley/pi-userland/issues/184)) ([04cf749](https://github.com/robhowley/pi-userland/commit/04cf7494f7f4364e83d4fc04fc534535759d4783))

## [0.2.1](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.2.0...pi-cmux-junction-v0.2.1) (2026-08-21)


### Bug Fixes

* **pi-cmux-junction:** track custom UI waits ([#180](https://github.com/robhowley/pi-userland/issues/180)) ([a943d14](https://github.com/robhowley/pi-userland/commit/a943d14de05baa4b32b4f391c912125b2cf81167))

## [0.2.0](https://github.com/robhowley/pi-userland/compare/pi-cmux-junction-v0.1.0...pi-cmux-junction-v0.2.0) (2026-08-20)


### Features

* **pi-cmux-junction:** add junction branch command ([#168](https://github.com/robhowley/pi-userland/issues/168)) ([2f2d44d](https://github.com/robhowley/pi-userland/commit/2f2d44dd1c692e57b6bd50ec90d8f31f3d693d8e))
* **pi-cmux-junction:** add junction fork command ([#169](https://github.com/robhowley/pi-userland/issues/169)) ([95f98e0](https://github.com/robhowley/pi-userland/commit/95f98e06e85a2114e7006a9e8f8cb68a3577690d))
* **pi-cmux-junction:** add lifecycle status pill ([#170](https://github.com/robhowley/pi-userland/issues/170)) ([293d756](https://github.com/robhowley/pi-userland/commit/293d75633df8390f6d241588ec1660c8a0050e89))
* **pi-cmux-junction:** preserve Pi config directory ([#171](https://github.com/robhowley/pi-userland/issues/171)) ([3bf56ce](https://github.com/robhowley/pi-userland/commit/3bf56ce4b90e1591642f568090597fecc9dab835))
* **pi-cmux-junction:** preserve repository-relative launch cwd ([#172](https://github.com/robhowley/pi-userland/issues/172)) ([3a814a9](https://github.com/robhowley/pi-userland/commit/3a814a94fbc7321ff1206dab699f107629d51ea7))
