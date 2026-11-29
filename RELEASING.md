# Release guide

This guide is for maintainers. For installation, offline use, and what happens when an update is offered, see the [README](README.md).

## Publish panel updates

The [panel feed workflow](.github/workflows/panel-feed.yml) polls the upstream's latest stable GitHub release every four hours and can also be started manually. It resolves the tag from GitHub's public `releases/latest` redirect without using the REST API or a token. It builds from that tag and records the exact Git commit in the manifest. The build job has no signing credentials. It disables upstream service-worker registration and browser update checks on desktop, with or without the upstream `file://` exclusion, while leaving the unsaved-data warning in place. If upstream changes the code the adaptation relies on, the build fails rather than publishing an untested bundle. The bundled upstream MIT license remains available with the panel.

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

The desktop wrapper applies its window title and panel heading at runtime, including for previously downloaded bundles. No new panel publication is needed for those branding changes.

## Build and release the wrapper

Run `npm run package` on each target OS to write installers to `release/`. The [desktop workflow](.github/workflows/desktop.yml) runs tests and uploads unsigned build artifacts for inspection. It does not publish an end-user release. An installer built without the configured panel public key cannot download the panel.

The run's **Artifacts** section lists ZIP downloads named `OpenOSC-Panel-Desktop-<version>-<os>-<arch>`, using the desktop version from `package.json`. On Windows, the installer and portable executable are uploaded separately, with `-setup` and `-portable` suffixes. Sign in to GitHub to download an artifact.

For a public wrapper release, build from the intended desktop version with its panel public key in place. Provide release signing credentials securely to electron-builder: a trusted Windows Authenticode certificate, or a macOS Developer ID Application certificate and notarization credentials. Test the resulting artifact and attach the signed packages to a separate desktop release (for example `desktop-v0.4.0`), not to `panel-feed`.

### Windows desktop update channel

1. In GitHub, create the `windows-desktop-release` Actions environment, restrict deployments to `main`, and add `DESKTOP_SIGNING_PRIVATE_KEY` as an environment secret. Its Ed25519 public key must match `desktop-public-key.pem`. Do not reuse the panel-feed key or commit either private key.
2. Set the intended stable version in `package.json` and `package-lock.json`. Run **Prepare Windows desktop release** on `main`. It builds the x64 installer and portable executable, signs a manifest containing their sizes and SHA-256 digests, and creates a draft `desktop-v<version>` release.
3. Test both executables before publishing the draft as the **latest** stable release. Do not mark the `panel-feed` prerelease as latest. Clients ignore same or older versions and read `desktop-manifest.json` from the latest stable release. Keep the executable names unchanged, and do not replace assets of an already published version.

The update signature verifies the exact files the client downloads. It does not sign the `.exe` for Windows or remove operating-system warnings. If adding Authenticode signing, sign the executables before generating `desktop-manifest.json`.
