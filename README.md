# OpenOSC Panel Desktop

An Electron app for the [OpenOSC Panel](https://github.com/Fyfar/openosc-panel). The desktop app downloads a verified production build on first launch, then opens that local copy without waiting for the internet. Panel updates are independent of Electron app releases.

> **Electrical safety:** The device's USB connection is not isolated. The probe ground is tied to the computer ground. Never measure mains with the USB cable connected.

## Install and use

Install a signed desktop release for your OS when one is available. The first launch needs an internet connection and a published panel feed. If the download or verification fails, the app explains the failure and offers a retry. Later launches work offline; internet access is only needed to check for or download panel updates.

| Platform | Build outputs | No-install option |
|---|---|---|
| Windows | NSIS installer and portable `.exe` | The portable executable does not run an installer. |
| macOS | `.dmg` and `.zip` | Extract the `.app` from the ZIP. A distributed app should be signed and notarized. |
| Linux | `.deb` and AppImage | Mark the AppImage executable and run it. Your distribution may require FUSE and a supported Chromium sandbox setup. Do not disable the sandbox. |

These are packaging targets, not a claim that every OS or architecture has been tested. CI builds for the architecture of each host runner. No-install distributions still use a profile on the current computer; copying the executable does **not** copy settings, recordings, or cached panel versions.

### Connect a device

- The reference device is **ZOYI ZT703S** with **OpenOSC 0.21.4 or newer**. Upstream recommends 0.21.9 or newer; some features need newer firmware. Stock firmware is not supported. The ZT706S has not been verified by this project.
- Enable USB in **Settings → Files & USB** on the device and use the 200/100 performance profile. Connect it with a USB data cable, click **Connect device**, and select the serial port.
- On Linux, your user needs access to the serial device. Depending on the distribution this can mean membership in `dialout` or `uucp`, or a distribution-specific udev rule. After changing group membership, sign out and back in. On any OS, close other apps using the same port.

No physical device was available for development. USB communication, reconnects and device mode switching still need to be tested on Windows, macOS and Linux. The automated Electron smoke test verifies the Web Serial API is available, not communication with hardware.

### Updates and data

- The app checks in the background after opening the panel. **Panel → Check for Panel Updates** checks on demand.
- **Later** keeps the current version. **Download** verifies and stages the update; it does not reload the open panel. Quit and reopen the app when you are ready to switch. A version that fails verification or startup does not replace the last working version.
- **Panel → Use Previous Panel Version** stages a rollback. A rollback does not delete saved recordings, but an older panel might not understand data written by a future version. Export important measurements before switching.
- Downloaded panel builds and the Chromium profile are separate. The same local origin and profile are kept across updates, including the panel's saved multimeter recordings. Upstream does not save settings, scope captures or Bode results between visits. Data from the browser-hosted panel is not imported automatically.
- Electron wrapper updates are installed separately. This app does not download new versions of itself.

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

## Publish panel updates

The [panel feed workflow](.github/workflows/panel-feed.yml) polls the upstream's latest stable GitHub release every four hours and can also be started manually. It builds from that tag and records the exact Git commit in the manifest. The build job has no signing credentials. It adapts the upstream PWA for local storage management, while leaving its unsaved-data warning in place. If upstream changes the code the adaptation relies on, the build fails rather than publishing an untested bundle. The bundled upstream MIT license remains available with the panel.

One-time setup in `HakDavid/openosc-panel-desktop`:

1. Generate an Ed25519 key pair in a secure directory outside the repository. For example, with OpenSSL:

   ```shell
   openssl genpkey -algorithm ED25519 -out panel-private-key.pem
   openssl pkey -in panel-private-key.pem -pubout -out panel-public-key.pem
   ```

2. Commit only `panel-public-key.pem` at the repository root. Add the private PEM as the repository Actions secret `PANEL_SIGNING_PRIVATE_KEY`. Keep a secure backup; never commit the private key.
3. Set the repository Actions variable `PANEL_FEED_ENABLED` to `true` and run **Publish panel updates**. The workflow publishes to the `panel-feed` prerelease in the desktop repo. That release must be publicly readable and allow asset updates. Bundles are made available before the signed manifest points to them.
4. Verify the feed before distributing wrappers. The wrapper embeds the public key and verifies the manifest's signature and the build's size and SHA-256 digest. Do not replace the signing key without planning a migration for existing installations.

Once configured, publishing a panel version does not require a new desktop package or a manual release.

## Build and release the wrapper

Run `npm run package` on each target OS to write installers to `release/`. The [desktop workflow](.github/workflows/desktop.yml) runs tests and uploads unsigned build artifacts for inspection. It does not publish an end-user release. An installer built without the configured panel public key cannot download the panel.

For local Windows testing without the update feed, run `npm run panel:build` and then `npm run package:win-local`. The unsigned installer and portable executable in `release/local/` include that panel version and work offline on the first launch. This separate local build uses its own profile and does not check for panel updates; rebuild it to try a newer panel. Do not use it as the public release.

For a public wrapper release, build from the intended desktop version with its panel public key in place. Provide release signing credentials securely to electron-builder: a trusted Windows Authenticode certificate, or a macOS Developer ID Application certificate and notarization credentials. Test the resulting artifact and attach the signed packages to a separate desktop release (for example `desktop-v0.1.0`), not to `panel-feed`.
