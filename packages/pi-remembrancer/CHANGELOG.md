# Changelog

## [0.7.1](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.7.0...pi-remembrancer-v0.7.1) (2026-12-08)


### Performance Improvements

* **pi-remembrancer:** skip automatic capture on reload ([#309](https://github.com/robhowley/pi-userland/issues/309)) ([cdcedb8](https://github.com/robhowley/pi-userland/commit/cdcedb8451dadc5a96607040314ecd8806f56972))

## [0.7.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.6.3...pi-remembrancer-v0.7.0) (2026-12-08)


### Features

* **pi-remembrancer:** group and align the proposals inbox ([#308](https://github.com/robhowley/pi-userland/issues/308)) ([10c778e](https://github.com/robhowley/pi-userland/commit/10c778e80dfd3075dd54b6427d0bff7bcdd0c6a6))
* **pi-remembrancer:** summarize capture status ([#306](https://github.com/robhowley/pi-userland/issues/306)) ([5c72923](https://github.com/robhowley/pi-userland/commit/5c729239e660a033d3be2ce6acbc6e0a64202a78))

## [0.6.3](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.6.2...pi-remembrancer-v0.6.3) (2026-12-06)


### Bug Fixes

* **pi-remembrancer:** clarify expanded proposal review ([#290](https://github.com/robhowley/pi-userland/issues/290)) ([fc43c93](https://github.com/robhowley/pi-userland/commit/fc43c93d43118f797f49acc1aa9d9e278354ee2f))

## [0.6.2](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.6.1...pi-remembrancer-v0.6.2) (2026-12-04)


### Bug Fixes

* **pi-remembrancer:** suppress capture lock SQLite warnings ([#262](https://github.com/robhowley/pi-userland/issues/262)) ([eb42606](https://github.com/robhowley/pi-userland/commit/eb426061777285d48bf202b50fba1c91dd460dbf))


### Performance Improvements

* **pi-remembrancer:** accelerate session parsing ([#260](https://github.com/robhowley/pi-userland/issues/260)) ([dbc8bf8](https://github.com/robhowley/pi-userland/commit/dbc8bf8706d8f611a750a30918c6183a5b68a21e))

## [0.6.1](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.6.0...pi-remembrancer-v0.6.1) (2026-12-01)


### Performance Improvements

* **pi-remembrancer:** reduce capture and inbox overhead ([#257](https://github.com/robhowley/pi-userland/issues/257)) ([c751337](https://github.com/robhowley/pi-userland/commit/c7513371265d05025a0fb3dc9e532bcd48e1a08d))

## [0.6.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.5.1...pi-remembrancer-v0.6.0) (2026-11-26)


### Features

* **pi-remembrancer:** add capture now command ([#250](https://github.com/robhowley/pi-userland/issues/250)) ([1a1bfb9](https://github.com/robhowley/pi-userland/commit/1a1bfb976a09f2038930fc36bfb30e26b5b4c3d3))
* **pi-remembrancer:** add collapsed-first proposal review overlay ([#244](https://github.com/robhowley/pi-userland/issues/244)) ([615a374](https://github.com/robhowley/pi-userland/commit/615a374d524139d3591525072ca0733ec66dc5f2))
* **pi-remembrancer:** bound automatic capture reviews ([#248](https://github.com/robhowley/pi-userland/issues/248)) ([94e287a](https://github.com/robhowley/pi-userland/commit/94e287a311bb2707a1687026f074931477500339))
* **pi-remembrancer:** detach automatic capture from session shutdown ([#242](https://github.com/robhowley/pi-userland/issues/242)) ([54225d7](https://github.com/robhowley/pi-userland/commit/54225d77192fc83f101f4d0e03a82658ea74348f))


### Bug Fixes

* **pi-remembrancer:** bound proposal evidence growth ([#246](https://github.com/robhowley/pi-userland/issues/246)) ([71629ba](https://github.com/robhowley/pi-userland/commit/71629ba814cb023e3bbce9eed996fdd05ae2623a))
* **pi-remembrancer:** paginate oversized proposal responses ([#245](https://github.com/robhowley/pi-userland/issues/245)) ([d311f00](https://github.com/robhowley/pi-userland/commit/d311f00f8f8ab0773e85d2ab77e8f7c2cbf977ea))
* **pi-remembrancer:** persist capture attempt limits and pause state ([#247](https://github.com/robhowley/pi-userland/issues/247)) ([75df0f4](https://github.com/robhowley/pi-userland/commit/75df0f47591aa3fa0313d50a0a9c885901d15d90))


### Code Refactoring

* **pi-remembrancer:** use one capture reviewer session ([#249](https://github.com/robhowley/pi-userland/issues/249)) ([b944ddf](https://github.com/robhowley/pi-userland/commit/b944ddf7122d0bf972d85534c03bf0206ab51529))

## [0.5.1](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.5.0...pi-remembrancer-v0.5.1) (2026-11-13)


### Bug Fixes

* **pi-remembrancer:** include saved proposals in manual catch-up ([#241](https://github.com/robhowley/pi-userland/issues/241)) ([716853b](https://github.com/robhowley/pi-userland/commit/716853b7b980cd42f5ed379c464019171fccfb27))
* **pi-remembrancer:** prevent oversized capture task responses ([#239](https://github.com/robhowley/pi-userland/issues/239)) ([f3ef0d8](https://github.com/robhowley/pi-userland/commit/f3ef0d85aef8f2622cc6c2f7a4678e043e8b79e1))

## [0.5.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.4.0...pi-remembrancer-v0.5.0) (2026-11-13)


### Features

* **pi-remembrancer:** add opt-in automatic task proposals ([#236](https://github.com/robhowley/pi-userland/issues/236)) ([2b7fd55](https://github.com/robhowley/pi-userland/commit/2b7fd5580280e0e80ebc86138d5f108a4a3df3a5))


### Bug Fixes

* **pi-remembrancer:** clarify capture and proposal workflows ([#238](https://github.com/robhowley/pi-userland/issues/238)) ([d3f1ca0](https://github.com/robhowley/pi-userland/commit/d3f1ca03e5a03fe75c7ea719fb79ab94ea951362))

## [0.4.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.3.0...pi-remembrancer-v0.4.0) (2026-11-10)


### Features

* **pi-remembrancer:** group review evidence metadata ([#233](https://github.com/robhowley/pi-userland/issues/233)) ([a0fb370](https://github.com/robhowley/pi-userland/commit/a0fb3706b770c2ba992678ce86b76a63633841bf))
* **pi-remembrancer:** use compact discovery for catch-up ([#231](https://github.com/robhowley/pi-userland/issues/231)) ([aa19f92](https://github.com/robhowley/pi-userland/commit/aa19f929bd4f341f391a9e7b432d24e074a4ccc0))


### Performance Improvements

* **pi-remembrancer:** increase review page limits ([#234](https://github.com/robhowley/pi-userland/issues/234)) ([f1ee226](https://github.com/robhowley/pi-userland/commit/f1ee2267ace546d1636048ee9468621fd8eb983e))

## [0.3.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.2.0...pi-remembrancer-v0.3.0) (2026-11-06)


### Features

* **pi-remembrancer:** add bounded historical seeding ([#226](https://github.com/robhowley/pi-userland/issues/226)) ([022518c](https://github.com/robhowley/pi-userland/commit/022518c95dd7a062194d7ba2ad016be212ff7d1b))
* **pi-remembrancer:** add compact review result rendering ([#229](https://github.com/robhowley/pi-userland/issues/229)) ([b04e28d](https://github.com/robhowley/pi-userland/commit/b04e28d77168f4fa25f71bed5f4441445e1afc5d))
* **pi-remembrancer:** add compact task listing recipe ([#225](https://github.com/robhowley/pi-userland/issues/225)) ([e6a0c48](https://github.com/robhowley/pi-userland/commit/e6a0c484ea6107a271ba4edd88a506e53063d806))
* **pi-remembrancer:** clarify obligations and dependencies ([#224](https://github.com/robhowley/pi-userland/issues/224)) ([95ac54c](https://github.com/robhowley/pi-userland/commit/95ac54c5a082542c2810b314cde9cd3b0e3b2dbd))
* **pi-remembrancer:** define task context linking convention ([#222](https://github.com/robhowley/pi-userland/issues/222)) ([a165eab](https://github.com/robhowley/pi-userland/commit/a165eab65dc689560387126db8e6cbc0ffa518d6))


### Bug Fixes

* **pi-remembrancer:** bound seed archive memory ([#227](https://github.com/robhowley/pi-userland/issues/227)) ([15be147](https://github.com/robhowley/pi-userland/commit/15be14793ce1d6c998749fac2f869b995a60fe87))

## [0.2.0](https://github.com/robhowley/pi-userland/compare/pi-remembrancer-v0.1.0...pi-remembrancer-v0.2.0) (2026-11-04)


### Features

* **pi-remembrancer:** add Taskwarrior task management and cross-session reviews ([#220](https://github.com/robhowley/pi-userland/issues/220)) ([24c0498](https://github.com/robhowley/pi-userland/commit/24c04987839970a9c9bd49a1e4914b11ed824bc2))
