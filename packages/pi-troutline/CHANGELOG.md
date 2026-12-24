# Changelog

## [1.0.0](https://github.com/robhowley/pi-userland/compare/pi-troutline-v0.1.0...pi-troutline-v1.0.0) (2026-12-24)


### ⚠ BREAKING CHANGES

* **pi-troutline:** cut over to Chord and native Pi sessions ([#367](https://github.com/robhowley/pi-userland/issues/367))

### Features

* **pi-troutline:** add /kick for channel guests ([#350](https://github.com/robhowley/pi-userland/issues/350)) ([68ae077](https://github.com/robhowley/pi-userland/commit/68ae0774b74ae39f726b6cc9b7fa43e7c2075810))
* **pi-troutline:** add an IRC-style browser board for Pi ([#334](https://github.com/robhowley/pi-userland/issues/334)) ([6cc0e60](https://github.com/robhowley/pi-userland/commit/6cc0e6020cf97c7af54d6fdc18d8f65a12fbd841))
* **pi-troutline:** download worker transcripts as JSONL ([#348](https://github.com/robhowley/pi-userland/issues/348)) ([a7ec33c](https://github.com/robhowley/pi-userland/commit/a7ec33c093e34e87da28dc0f536770d3365c8074))
* **pi-troutline:** edit queued messages before delivery ([#352](https://github.com/robhowley/pi-userland/issues/352)) ([0cdb25c](https://github.com/robhowley/pi-userland/commit/0cdb25c118405bc901a186951dc414eaa0984b61))
* **pi-troutline:** recall sent prompts as editable drafts ([#353](https://github.com/robhowley/pi-userland/issues/353)) ([c57c1d9](https://github.com/robhowley/pi-userland/commit/c57c1d9aa397692de22079ef6e4308564b281f9b))
* **pi-troutline:** restore the hot reload launch flag ([#369](https://github.com/robhowley/pi-userland/issues/369)) ([24aa9d1](https://github.com/robhowley/pi-userland/commit/24aa9d1e22c58b401684169b791e9a8d6d7a81d1))
* **pi-troutline:** send /notice to the current room ([#343](https://github.com/robhowley/pi-userland/issues/343)) ([62de0d2](https://github.com/robhowley/pi-userland/commit/62de0d2c4ce4de078070aa682a4e7c7478faeb19))
* **pi-troutline:** send images in shared rooms ([#339](https://github.com/robhowley/pi-userland/issues/339)) ([99512c6](https://github.com/robhowley/pi-userland/commit/99512c65aae42e25152d4aa79d918e554a4c0ca2))
* **pi-troutline:** send shared text to named agents ([#340](https://github.com/robhowley/pi-userland/issues/340)) ([67a188c](https://github.com/robhowley/pi-userland/commit/67a188c36ca9f20c8aef89686bb1b3849c6bc2ae))
* **pi-troutline:** show session events in channel history ([#354](https://github.com/robhowley/pi-userland/issues/354)) ([72cd64c](https://github.com/robhowley/pi-userland/commit/72cd64c32b8ef92ccc70d8a7e6ff4f4404cac640))


### Bug Fixes

* **pi-troutline:** clear accepted composer submissions immediately ([#338](https://github.com/robhowley/pi-userland/issues/338)) ([8108970](https://github.com/robhowley/pi-userland/commit/8108970f1635b228a0e7110cb1130c0520024b31))
* **pi-troutline:** keep reply streaming out of the status area ([#372](https://github.com/robhowley/pi-userland/issues/372)) ([2d1789e](https://github.com/robhowley/pi-userland/commit/2d1789e2a06e05099e9855ccbc9bcb07efe21832))
* **pi-troutline:** queue shared prompts and image attachments ([#362](https://github.com/robhowley/pi-userland/issues/362)) ([7b56289](https://github.com/robhowley/pi-userland/commit/7b56289b1fba192c232bda4938b958e811904dfb))
* **pi-troutline:** refresh context usage during turns ([#349](https://github.com/robhowley/pi-userland/issues/349)) ([9a4cc7e](https://github.com/robhowley/pi-userland/commit/9a4cc7efa27923edb0d1bdb71b2fc83d5ac20940))
* **pi-troutline:** remove experimental theme switching ([#341](https://github.com/robhowley/pi-userland/issues/341)) ([9e75728](https://github.com/robhowley/pi-userland/commit/9e75728435bee19c38350fcdb0b15614ce2b7a74))
* **pi-troutline:** render inline formatting in numbered replies ([#342](https://github.com/robhowley/pi-userland/issues/342)) ([4ad5b97](https://github.com/robhowley/pi-userland/commit/4ad5b97288b75ce4882c533bf7083579a6f6bf69))
* **pi-troutline:** render labeled Markdown links consistently ([#344](https://github.com/robhowley/pi-userland/issues/344)) ([56ffcc3](https://github.com/robhowley/pi-userland/commit/56ffcc3beddbe5814e885ee273a6320d6843edc3))
* **pi-troutline:** render notices as channel messages ([#345](https://github.com/robhowley/pi-userland/issues/345)) ([b2e5dfd](https://github.com/robhowley/pi-userland/commit/b2e5dfd366a9770831544582542ad2f563b3faf1))
* **pi-troutline:** restore the macOS browser hostname ([#370](https://github.com/robhowley/pi-userland/issues/370)) ([cf265ce](https://github.com/robhowley/pi-userland/commit/cf265ce6000d11d45168237b33d3a7a3c8fd13a3))
* **pi-troutline:** run shared /new without confirmation ([#351](https://github.com/robhowley/pi-userland/issues/351)) ([f983442](https://github.com/robhowley/pi-userland/commit/f983442e29d247889a287bc9151362c41b693fbf))
* **pi-troutline:** use Pi’s native prompt queue ([#356](https://github.com/robhowley/pi-userland/issues/356)) ([4deb009](https://github.com/robhowley/pi-userland/commit/4deb009137eb2db908b0c7e96f346f3d7fc9a4ba))


### Performance Improvements

* **pi-troutline:** cut test suite wall time ([#337](https://github.com/robhowley/pi-userland/issues/337)) ([2a9303b](https://github.com/robhowley/pi-userland/commit/2a9303ba9c00ec53d26c5a7686b1fea78a1f2803))


### Code Refactoring

* **pi-troutline:** cut over to Chord and native Pi sessions ([#367](https://github.com/robhowley/pi-userland/issues/367)) ([3b0ff2e](https://github.com/robhowley/pi-userland/commit/3b0ff2e431d5ed1d366cdc3c414c8d231ceef5f4))
