# OpenOSC Panel Desktop

An Electron app for the [OpenOSC Panel](https://github.com/Fyfar/openosc-panel). The desktop app downloads a verified production build on first launch, then opens that local copy without waiting for the internet. Panel updates are independent of Electron app releases.

> **Electrical safety:** The device's USB connection is not isolated. The probe ground is tied to the computer ground. Never measure mains with the USB cable connected.

## Install and use

Install a signed desktop release for your OS when one is available. The first launch needs an internet connection and a published panel feed. If the download or verification fails, the app explains the failure and offers a retry. Later launches work offline; internet access is only needed to check for or download panel updates.

**Version 0.4.0 test downloads (unsigned):**

- [Windows x64 installer (ZIP)](https://github.com/HakDavid/openosc-panel-desktop/actions/runs/46155508127/artifacts/15267194860) — extract the ZIP and run `-setup.exe`.
- [Windows x64 portable (ZIP)](https://github.com/HakDavid/openosc-panel-desktop/actions/runs/46155508127/artifacts/15267970618) — extract the ZIP and run `-portable.exe` without installing.
- [Linux x64 (ZIP)](https://github.com/HakDavid/openosc-panel-desktop/actions/runs/46155508127/artifacts/15267059930) — includes a `.deb` for Debian/Ubuntu and an AppImage that does not require installation.
- [macOS Apple Silicon / ARM64 (ZIP)](https://github.com/HakDavid/openosc-panel-desktop/actions/runs/46155508127/artifacts/15267272745) — includes a `.dmg` and a zipped `.app`. This build is not notarized, so macOS may block it.

Sign in to GitHub to download these ZIPs. If a link has expired or you want a newer build, open the [desktop workflow](https://github.com/HakDavid/openosc-panel-desktop/actions/workflows/desktop.yml), select a successful run on `main`, and look under **Artifacts**.

| Platform | Build outputs | No-install option |
|---|---|---|
| Windows | NSIS installer and portable `.exe` | The portable executable does not run an installer. |
| macOS | `.dmg` and `.zip` | Extract the `.app` from the ZIP. A distributed app should be signed and notarized. |
| Linux | `.deb` and AppImage | Mark the AppImage executable and run it. Your distribution may require FUSE and a supported Chromium sandbox setup. Do not disable the sandbox. |

These are packaging targets, not a claim that every OS or architecture has been tested. CI builds for the architecture of each host runner. No-install distributions still keep their Chromium profile on the current computer; copying the executable does **not** copy settings or recordings.

On Windows, the portable `.exe` unpacks Electron and the app into a temporary folder at each launch, even if you have already extracted the download ZIP. The splash screen is shown during this step. In a local Windows test, the main window appeared after 14-19 seconds from the portable `.exe`, compared with about half a second when launching the same build from its unpacked folder. These timings measure when the window appears, not when the panel finishes loading. For faster startup, use the installer, which unpacks the app only once.

The Windows portable build stores downloaded panel versions in `OpenOsc_PanelRepositories`, beside the `.exe`. Keep that folder with the executable when moving it for offline use. The executable's directory must be writable to download or update the panel. When the portable cache is not present yet, valid versions from the older profile cache are copied, not moved. Installed builds and the other no-install builds still keep their panel cache in the user profile.

### Connect a device

- The reference device is **ZOYI ZT703S** with **OpenOSC 0.21.4 or newer**. Upstream recommends 0.21.9 or newer; some features need newer firmware. Stock firmware is not supported. The ZT706S has not been verified by this project.
- Enable USB in **Settings → Files & USB** on the device and use the 200/100 performance profile. Connect it with a USB data cable, click **Connect device**, and select the serial port.
- On Linux, your user needs access to the serial device. Depending on the distribution this can mean membership in `dialout` or `uucp`, or a distribution-specific udev rule. After changing group membership, sign out and back in. On any OS, close other apps using the same port.

No physical device was available for development. USB communication, reconnects and device mode switching still need to be tested on Windows, macOS and Linux. The automated Electron smoke test verifies the Web Serial API is available, not communication with hardware.

### Updates and data

- The app checks in the background after opening the panel. **Panel → Check for Panel Updates** checks on demand.
- **Later** keeps the current version. **Download** verifies and saves the update; it does not reload the open panel.
- **Panel → Saved Panel Versions** lists saved versions, newest first. **Latest (automatic)** is the default and uses the newest working version already downloaded. Select a specific version to keep using it even if newer versions are downloaded. The selection applies after quitting and reopening and works offline. A version that fails verification or startup does not replace the last working version.
- The app keeps downloaded versions in the selected panel storage folder instead of pruning older versions. Versions deleted by older desktop builds cannot be recovered from the local cache. Avoid running pre-0.4.0 desktop builds against the same folder, as they can still prune it.
- **Panel → Use Previous Panel Version** is a shortcut for selecting the previous working version. Switching does not delete recordings, but older panels may not understand data written by newer ones. Export important measurements before switching.
- Downloaded panel builds and the Chromium profile are separate. The same local origin and profile are kept across updates, including the panel's saved multimeter recordings. Upstream does not save settings, scope captures or Bode results between visits. Data from the browser-hosted panel is not imported automatically.
- Windows x64 builds that include the desktop updater check for a newer desktop release in the background on startup. You can also use **Settings → Check for Desktop App Updates**. The download and the launch each require confirmation. Portable updates are placed next to your current executable, without replacing it. The verification uses the project's update signature, not a Windows Authenticode signature. Linux, macOS and local test builds still update manually.

### Desktop settings

- **Settings → Language → System Default** follows the primary system language: Czech or German when supported, otherwise English. You can also select English, Czech or German manually for the desktop menus, loading screen and dialogs. The upstream panel's language is controlled separately.
- **Settings → Panel Storage Folder → Choose Storage Folder…** lets you select a parent folder. The app creates `OpenOsc_PanelRepositories` inside it. If that location has no panel cache, verified versions are copied from the old cache. If it already has a cache, the app uses that cache without replacing it. The original folder is not deleted. Use **Use Default Storage Folder** to restore the normal location. Quit and reopen the app to apply a folder change.
- Folder selection is available in installed and portable downloads, not in local development builds that bundle the panel. Language and folder preferences are kept in the user profile. Each Windows portable location has its own preferences, so moving its executable and default cache does not necessarily transfer a custom folder selection. Changing the cache location does not move recordings.

## Development

Requires Node.js 24 or later, npm, Git, and a desktop environment to run Electron.

```shell
npm ci
npm run panel:build -- v0.18.1
npm run start:dev
npm test
npm run test:smoke
```

Omit the tag to build the latest stable upstream release. The unpackaged app only loads the unsigned development bundle directly when started with `start:dev`. The smoke test uses temporary signing keys and an isolated profile, boots two signed versions with external DNS and update requests blocked, checks Web Serial availability, and verifies that IndexedDB data survives the version change. On headless Linux, run it under `xvfb-run -a`. The local panel build type-checks upstream; pass `--check` to run the full upstream checks too, as the publishing workflow does.

### Build a local Windows package

For local Windows testing without the update feed, run `npm run panel:build` and then `npm run package:win-local`. The unsigned installer and portable executable in `release/local/` include that panel version and work offline on the first launch. This separate local build uses its own profile and does not check for panel updates; rebuild it to try a newer panel. Do not use it as the public release.

Maintainers: see the [release guide](RELEASING.md) to configure the panel update feed and publish desktop releases.
