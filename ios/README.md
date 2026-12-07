# Z Note for iPhone — 2.8.0-preview.4

This directory contains the first iPhone project for Z Note. It reuses the existing editor, notebook format and mobile layout, with a Swift host for iOS 16 or newer.

**Current status:** preview 4 is prepared locally on Windows. Preview 3 completed Xcode simulator and Release builds, simulator storage validation, and signed TestFlight distribution. The preview 4 changes still need Mac compilation and validation; authenticated phone-to-PC OneDrive sync remains pending. There is no public App Store release. Passing JavaScript or packaging checks does not establish that a new native build or cloud sync works.

Preview 4 adds **Create notebook in OneDrive** for starting on the phone, bundles Z Note's public Microsoft client ID, improves sign-in failure reporting, and removes Keep awake from the phone app. It retains the shared backup fixes: incomplete photo restores are rejected before replacing notes, photo modification timestamps survive backup, and newer favourites/notebook moves are restored during merges. Existing expense booking dates, custom sidebar-logo and phone-layout work are included. The staged `settings.js` is checked byte-for-byte against the current source.

The simulator smoke test exercises real WKWebView storage and image decoding; it ran successfully for preview 3 and must run again for preview 4 on a Mac. The separate Windows native-host test is excluded from mobile CI because it launches a Windows executable.

The app's display name is **Z Note Preview**. Its bundle identifier remains `io.github.zweeee.znote.ios`; the prepared Apple version/build values are `2.8.0` / `4`. The editor displays `2.8.0-preview.4`.

## Build without owning a Mac

Development can continue on Windows. Xcode compilation runs on a Mac, including a hosted macOS runner. The prepared [iOS preview workflow](../.github/workflows/ios-preview.yml) selects Xcode 26.3 and performs unsigned simulator and Release device builds without an Apple membership or signing credentials. Standard GitHub-hosted runners are free for public repositories; private repositories have separate usage allowances. See [GitHub's runner documentation](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).

The workflow automatically runs when reviewed source is pushed to a `mobile-preview/**` branch and the iPhone/shared app or tests change. This allows validation on a source-only preview branch before merging it into the default branch. It uses read-only repository permissions and no signing credentials. Preview 4 changes are currently local.

Once the workflow is also on the default branch, it can be started manually:

1. Open **Actions → iOS preview validation → Run workflow**.
2. Select the branch to check and start the workflow.
3. Review the shared JavaScript checks, both Xcode builds, bundle hash validation and simulator storage test. The workflow retains separate build logs and synthetic smoke reports for seven days.

The workflow does not publish a release or upload an app to Apple. GitHub requires a `workflow_dispatch` workflow on the default branch before it can be started manually. See [running a workflow manually](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/manually-run-a-workflow).

On a Mac with Xcode 26 or newer, the iOS 26 SDK or newer and Node.js installed, run from the repository root. The build script checks these toolchain minimums before staging assets:

```sh
bash scripts/build-ios.sh
bash scripts/test-ios-simulator.sh
bash scripts/build-ios.sh device
```

The default target is the iOS Simulator. Outputs are placed in `.public-release/ios-build`, or in the directory provided by `ZNOTE_IOS_BUILD_DIR`, with `build-simulator.log`, `build-device.log` or `build-archive.log` for each mode. All three modes verify the actual built app's web assets and compare the current backup/restore source byte-for-byte. A simulator `.app` cannot be installed on an iPhone; the unsigned Release device build still requires distribution signing before installation.

The smoke driver creates a disposable iPhone simulator and deletes only that simulator afterwards. Its probe exists only in Debug simulator binaries and requires explicit test launch arguments. It saves a synthetic note, a real 1×1 PNG and a setting; terminates/relaunches the app; checks missing-photo rejection, metadata merge and complete backup restore; then reinstalls the same build over the existing app and checks persistence again. Reports are written to the build directory's `smoke` folder. A timeout or failed assertion fails CI. This proves same-build reinstall behavior only when actually run; it does not replace a prior-version migration or physical-device test.

`scripts/stage-ios-assets.cjs` copies an explicit application-file allowlist to `ios/ZNote/www`. It must never copy the whole workspace: personal notebooks, backups, photos, Windows helpers and signing material do not belong in the app bundle. Generated web assets can be rebuilt from source.

## Install on an iPhone

Preview 3 has been distributed through TestFlight. Preview 4 needs a new validated, signed upload before testers can install it. See the [Apple account and signing setup](APPLE-SETUP.md) when configuring another build environment. A signed device build needs the owner's Apple team, certificate and provisioning configuration. The local build script can produce an archive after signing is configured, but it does not export, upload or publish it automatically.

Keep the same bundle identifier and Apple team for future updates. Install updates over the existing app. Deleting the app removes its local notes; retain a JSON backup or a successfully synced notebook before reinstalling. Test the first update migration explicitly before sharing the app.

## OneDrive notebooks

Follow [OneDrive setup](ONEDRIVE-SETUP.md). Preview 4 bundles the public Microsoft client ID `1d1e8546-1f28-4767-87e1-3664975237a5`, so ordinary users sign in without registering an application. **Change Microsoft app setup** remains available for a custom registration. Work accounts may require their organization's approval. The first authenticated test needs a backed-up test notebook and both devices available.

Choose **Open existing notebook** for a PC notebook, or **Create notebook in OneDrive** to start with the phone's current data. Creation uses a fresh named container and uploads all current pages, photos, receipts and deletion records into its **Z Note notebook** folder. The connection is saved only after the initial upload succeeds. If creation fails, the phone's data and previous connection remain intact; any partial new cloud folder is kept for recovery. Retry with a different new name rather than reusing that partial folder.

The app is designed to use the same `pages`, `images` and `deleted` directories as Z Note on PC and Android. It stores notes locally for offline editing and syncs while open. The source-folder display uses the OneDrive location rather than a PC drive letter.

If the same page is edited on two devices before syncing, the existing newer-page-wins rule applies. It is not collaborative text merging. Sync before and after switching devices. Authentication, interrupted uploads, conflicts and migration from a previous iPhone build still need real-device/cloud verification.

## iPhone behavior

- Notes, tasks, priorities, boards, budgets and receipt attachments use the shared editor.
- The notebook drawer and touch controls use the phone layout.
- File/photo selection uses iOS pickers. **Add image** imports an image; it does not capture another app's screen.
- Backup export uses the iOS document picker. A cancelled export must not be reported as a saved backup.
- Keep awake is not offered on phones; the phone controls its normal screen sleep. Background synchronization is not promised.
- The Windows helper, Codex installer and Windows automatic updater are not included.
- Cloud files and exports are limited to 100 MB each in this preview.

Before a public release, repeat native and simulator validation for preview 4, finish physical-device and authenticated cloud testing, review the donation flow and privacy information for the intended App Store storefronts, and keep the production signing identity under the project owner's control.

Z Note source is MIT licensed. See [iOS component notices](THIRD_PARTY_NOTICES.md) and the shared [third-party credits](../THIRD_PARTY_NOTICES.md).
