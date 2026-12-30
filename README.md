# FlowMic

> Your phone is the mic. Your PC gets the words.

FlowMic turns the phone in your hand into a microphone for the computer in
front of you. You talk, and the transcribed text streams live into whatever
input field has focus on your PC.

- **Translate while you speak.** Say it in Chinese, type it in English.
- **Tidy up while you speak.** Rambling goes in, structured prose comes out.
- **Run it on your own network.** No account, no cloud relay, if that is what
  you want.

It is also a voice-notes app on its own: everything you say lands on a timeline
on the phone, whether or not a computer was listening.

---

## Download

Every release is on
[the Releases page](https://github.com/flowmicapp/flowmic/releases/latest), with
a SHA-256 checksum beside every file.

| Platform | State | What you get |
|---|---|---|
| **Windows 10/11 (64-bit)** | Shipped | MSI installer (en-US / zh-CN) and a portable zip, or [Microsoft Store](https://apps.microsoft.com/detail/xpdc172ftgj699) |
| **Android** | Shipped | [Google Play](https://play.google.com/store/apps/details?id=app.flowmic.android) (recommended, updates automatically) or [download latest APK](https://github.com/flowmicapp/flowmic/releases/latest/download/flowmic-release-latest.apk) (built-in update check), for Android 7.0 or later |
| **macOS (Apple Silicon)** | Shipped | Notarized, stapled zip for macOS 11 or later (Intel Macs are not supported), which Gatekeeper opens without warnings |
| **iOS / iPadOS** | Shipped | [App Store](https://apps.apple.com/app/id6801703347) for iOS or iPadOS 15 or later (see note below for where it is not offered) |
| **Linux (64-bit Intel/AMD)** | Shipped | `.deb` for Ubuntu and Debian, and a portable zip; tested on Ubuntu 22.04 LTS. Typing into other apps requires an X11 session. |

The Google Play build and the GitHub APK are signed with different keys, so
Android will not install one over the other. To switch channels, you must
uninstall first, and uninstalling deletes the notes stored on that phone.
Export your timeline as a zip inside the app before uninstalling to keep them.

The App Store listing is available in 147 countries and regions, but not in
mainland China or the 27 EU countries. If your App Store account is set to
mainland China or an EU country, use the web version instead: open
[flowmic.app/go](https://flowmic.app/go/) on the iPhone or iPad and pair it with
your computer. You also need a computer running FlowMic, because the phone is
the microphone and the words land on the computer.

---

## Quick start

1. Install FlowMic on your computer and start it.
2. Install the phone app on your Android phone or iPhone.
3. Scan the QR code the desktop app shows, then hold the button and talk.

To run the server on its own, without the desktop app:

```bash
docker compose up --build      # single user, SQLite in a volume
```

Building from source is covered in [CONTRIBUTING.md](CONTRIBUTING.md).

---

## How it works

```
   phone (Flutter)                                        PC (Tauri + Rust)
  ┌────────────────┐                                     ┌──────────────────┐
  │ mic ──► audio  │ ══ LAN sidecar  (no cloud at all) ══│ transcript ──►   │
  │        frames  │            ── or ──                 │ the focused      │
  │                │ ══ relay (when not on same network) │ input field      │
  └────────────────┘                                     └──────────────────┘
                              ▲
                        server-core
              one binary, two modes: standalone | saas
```

The server is one Node program. On your own network the desktop app runs it
locally as a sidecar: single user, SQLite on disk, and the local setup needs no
account. When the phone and the computer are not on the same network, the same
binary acts as a relay that carries frames between them and stores none of them.

Over the hosted relay, the phone streams your audio to the server for
transcription rather than passing the audio itself on to the computer.
Recognition runs on whichever engine your account settings name for the language
you speak, or on FlowMic's default cloud provider, Soniox, if you have not set
one. **What the relay keeps**: it holds audio in memory only (normally the last
few seconds so a dropped connection to the speech engine can recover, plus up to
about three minutes of unheard audio during a long recording while that
connection is down), never writes the audio to disk or keeps it after the
session, and stores billing records about each session for plan limits (such as
when it happened, how long you spoke, how many characters came out, and which
stretch of a recording has already been counted, never the words or the audio).
The resulting text is sent back to your phone and computer (or to your phone
alone if you save a note locally) without being stored on the relay. The relay
code is in this repository, though the Soniox connector is not; a self-hosted
relay uses any of the seven included engines (including a fully local one) and
stops with an explicit error if asked for Soniox rather than quietly switching
engines.

Where your voice and text go is decided by the two engines you configure, and
they are two separate settings. **Speech**: a local engine keeps your voice on
your own hardware, and cloud engines such as Soniox do not. **Language model**:
Translate, Organize and AI polish send text to whichever endpoint your settings
name. Configuring one of the two does not configure the other. There is more
detail under [Privacy](#privacy) below.

Speech recognition is pluggable. Seven engines are wired, including a fully
local one (sherpa-onnx) that needs no GPU and no account, plus OpenAI
Whisper/Realtime, Deepgram, FunASR, and any OpenAI-compatible endpoint you
point it at.

---

## Speech models

These models run on your own computer, so with one of them speech recognition needs no account or cloud service. The app goes by the language you speak: for each language it suggests one model, and when a recording starts it uses the model that belongs to the language set for that recording. If you pick a model for a language yourself, your choice is used and the app does not change it.

To fetch a model, open **Settings → Speech recognition → Built-in speech model** in the desktop app. Nothing is downloaded until you press the button for it. FlowMic does not host or mirror any model files; they come from their publishers, and the desktop app checks each one against a checksum before opening it.

| Spoken language | Pack to download | Size | Licence |
|---|---|---|---|
| **English**, **French**, **German**, **Spanish** | `sherpa-onnx-nemo-parakeet-tdt-0.6b-ultra-int8` | 465 MiB | CC-BY-4.0 |
| **Chinese (Mandarin)** | `sherpa-onnx-x-asr-zipformer-transducer-zh-en-punct-int8-2026-06-03` | 130 MiB | Apache-2.0 |
| **Japanese**, **Korean** | `sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17` | 228 MiB | FunASR Model 1.1 |
| **Russian** | `sherpa-onnx-nemo-transducer-punct-giga-am-v3-russian-2025-12-16` | 221 MiB | MIT |
| **All eight in one pack** | `sherpa-onnx-whisper-turbo` | 989 MiB | MIT |

English, French, German and Spanish share one download. That shared model needs 1 to 2 GB of memory, so on a computer with less than 8 GB the app suggests a smaller model instead: SenseVoice for English, Canary for French, and a NeMo FastConformer model for German and for Spanish. One larger model, whisper-turbo in the last row, covers all eight languages.

On Windows and Linux, there is also a small second model for Chinese, English, French and Russian that shows words while you talk. It is optional, and the final text always comes from the main model. On a Mac, the second model is not offered, and the app recommends SenseVoice for Chinese instead of X-ASR. SenseVoice shows words while you talk on every system without a second model. Cantonese is recognised by SenseVoice, but it is not offered in the language picker and needs an engine configured by hand.

If the suggested model is not there, but another downloaded model can recognise the language, that one is used. If none of the downloaded models can recognise it, recording stops with an error that says so; a model for a different language is never used in its place.

Two licence facts that are easy to get wrong. The **engine** (sherpa-onnx) is
Apache-2.0; the **weights** carry their own licences, which is why every pack
above lists one and why the app shows it on the pack's card. And
SenseVoice-small is under the **FunASR Model License v1.1, which is
not an OSI-approved open-source licence** and carries non-standard terms. Read
it before you rely on it commercially.

### When to use an offline model

Choose an offline model if you don't want your voice leaving your computer for recognition, have no internet or a poor connection, dictate a lot, or have used up your plan minutes. Your voice goes straight from your phone over the local network, no minutes are used, and a downloaded model works without internet on that network. Offline models work well for English, French, German, Spanish, Russian, and Chinese. If you often switch languages, whisper-turbo covers all eight languages in one download, but it's slower.

Cloud recognition is the better choice for Japanese and Korean, for Chinese mixed with English technical terms, and on an old computer or one with less than 8 GB of memory. It is used when your phone and computer are connected through **Cloud relay** instead of the local network.

A speech model only turns speech into text, while AI polish, Translate, and Organize each need a language model as well, set up separately. You can use a cloud service, which means your text is sent to it and you need internet, or a model running on your own computer so those features work without internet too. Without a language model, the app types the text as it was recognised, and Translate and Organize don't work.

- Download the model before you need it, while you have a good connection, because models can be up to about 1 GB.
- Right after you start the desktop app, or when you first speak another language, loading the model into memory takes time (it isn't downloaded again). The large model takes half a minute or more. You can speak while the model loads, and the text appears once it's loaded. To avoid waiting, make a short recording beforehand.
- Set **Spoken language** on your phone to the language you're actually speaking, and stick to one language in each recording. The app chooses the model based on this setting.
- Don't speak too far from your phone's microphone, because a very quiet recording can be mistaken for silence.

### Not using the built-in packs

Three other setups work, and they differ in one way you will feel immediately:

- **A self-hosted streaming service** (FunASR over WebSocket) gives you live
  text while you speak.
- **A self-hosted batch endpoint** (Whisper, or anything speaking the
  OpenAI-compatible `/audio/transcriptions` API) gives you **no live text**: the
  line stays empty while you hold the button, and the whole utterance lands when
  you release it.
- **A cloud key of your own** (Deepgram, OpenAI Realtime) streams, and your
  audio goes to that vendor.

---

## Repository layout

Mobile verification and release builds use Flutter **3.44.0**, matching the CI
pin. See [the mobile README](apps/mobile/README.md) for SDK selection.

| Path | What |
|---|---|
| `apps/desktop` | Desktop app for Windows, macOS, and Linux: Tauri v2, Vue 3, and a Rust layer that types into the focused window |
| `apps/mobile` | Flutter phone app for Android and iOS |
| `apps/server-core` | The Node server: local sidecar and relay in one binary, plus the seven speech engines |
| `packages/protocol` | `@flowmic/protocol`: the event whitelist, schemas, error codes, and Dart codegen. **Apache-2.0** |

---

## Privacy

- **On your own network, audio goes straight from the phone to the computer and
  does not pass through FlowMic's servers.** The desktop app checks flowmic.app
  for a newer version at start-up (and on Windows its embedded browser makes its
  own start-up connections), while the phone stays connected to FlowMic's
  servers. In the captured sessions, a signed-out desktop app was silent after
  start-up, a signed-in one kept a small heartbeat to the cloud relay, and no
  FlowMic traffic went to analytics or telemetry addresses.
- **Your engines are a separate question, and there are two of them.** With the
  built-in speech engine the audio stayed on the local network in every captured
  session; with a cloud engine such as Soniox that you set up with your own key,
  the computer sends the audio straight to that provider. Translate, Organize
  and AI polish send text to whichever language-model endpoint your settings
  name. A fresh install names none, and one of the presets on offer is a cloud
  vendor. Configuring a speech engine does not configure a language model.
- **The relay does not store transcripts.** It hands frames from the phone to
  the PC and forgets them. The server-side history endpoints do not merely go
  unused: they refuse, out loud, with a named error code.
- **The timeline lives on your devices**, and both ends can export it. Exports
  are plaintext by design, so anyone who gets the file can read it, and a
  delivered entry records the title of the window that received the text. An
  export can therefore contain window titles from your other applications.
- **The local-network channel is encrypted when the pairing is recent.** A
  pairing made by scanning the QR code uses TLS and pins the computer's key from
  the QR itself, checked on every later connection. A pairing made before that
  shipped stays in the clear until you pair again, and a configuration switch on
  the computer can turn the whole thing off.
- **Blind storage is a table, not yet a feature.** The schema and the
  server-side guard for the zero-knowledge store exist; the client that would
  write to it does not. Nothing is stored blind today, because nothing is stored
  there at all.

[SECURITY.md](SECURITY.md) has the full boundary list, including what is still
open.

---

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) first, then [CLAUDE.md](CLAUDE.md) for
repository rules.

Please report security issues privately through
[SECURITY.md](SECURITY.md) rather than in a public issue.

---

## Support

Bug reports and feature requests go through GitHub issues. For private
deployment or customisation, write to **github@flowmic.app**.

---

## License

FlowMic is **[AGPL-3.0-only](LICENSE)**.

You can run it, modify it, and self-host it freely. If you run a *modified*
version as a network service that other people use, you have to publish your
modifications. Running it for yourself, on your own machine, on your own LAN, or
inside your company, triggers no obligation at all.

Two deliberate carve-outs:

- **`packages/protocol` is [Apache-2.0](packages/protocol/LICENSE).** Writing a
  third-party FlowMic client should not pull you into the AGPL. We want other
  clients to exist.
- **Official builds distributed through app stores** carry an additional
  permission from us, the copyright holders, granting the rights those stores'
  terms require. The full text is in
  [LICENSE-APP-STORE-EXCEPTION.md](LICENSE-APP-STORE-EXCEPTION.md), and it is
  what makes an AGPL application distributable on the App Store. It applies to
  builds *we* publish; it is not a general relicensing.

Because that second carve-out depends on us holding the copyright, contributions
require a CLA. See [CONTRIBUTING.md](CONTRIBUTING.md).
