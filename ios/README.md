# Z Note for iPhone — 2.8.0-preview.6

This directory contains the first iPhone project for Z Note. It reuses the existing editor, notebook format and mobile layout, with a Swift host for iOS 16 or newer.

Preview 6 adds an optional connection to a desktop notebook in Google Drive. The same iPhone also supports a single Google Drive file, OneDrive or local storage. Only one sync source is active at a time.

## Connect the same notebook on Windows and iPhone

1. Save independent backups on both devices before changing source. In **Style & data → Sync & backup**, choose **Download a backup**. Use sample notes first. Only sync content you have permission to store in the selected Google account.
2. Use [Drive for desktop](https://support.google.com/drive/answer/10838124) with the same Google account as the iPhone. Make **My Drive → Z Note notebook** available in File Explorer. It must be a single real folder directly under My Drive containing the three folders `pages`, `images` and `deleted`. Let Drive finish downloading. Keep the original copy as a backup.
3. In desktop Z Note choose **Source folder → Open existing notebook…** and select that exact Google Drive folder. **Combine both** sends local notebooks, attachments and trash to this folder. Review the selection before confirming, then sync and wait for Drive to finish uploading. Editing the former OneDrive copy will no longer update this folder.
4. On iPhone select **Cloud sync → Open PC folder in Google Drive**. Review the optional access request, sign in and confirm the location. Use **Combine both** only if you want this phone's local data in that folder too.
5. Change a sample page on the PC, sync and wait for Drive, then tap **Sync now** on iPhone. Test the other direction with a photo and a PDF receipt. Confirm offline reopening and the notebook location after relaunch. Live account and device testing is still required.

The extra sign-in requests Google's [restricted Drive scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) because desktop-created files need ongoing read and write access. It grants the ability to view, change and delete all Drive files. The iOS folder client limits discovery to the named notebook in My Drive, pins its folder IDs, and only transfers recognized notebook records. It keeps the grant separate from the limited phone-to-phone connection. Use a listed OAuth tester during development. Review Google's verification requirements before public distribution.

Wait for each sync before editing on the other device. Pages use the newer whole-page revision. Sync checks Drive revisions and uses conditional writes where available. Concurrent final writes can still race, and multi-file changes may take several syncs. Keep independent backups. Each individual file is limited to 100 MiB.

## Try Google Drive on two phones

1. Update the installed apps in place. Save a backup on both phones and start with sample data. During testing, use an account on the Google OAuth test-user list.
2. On the first phone, open **Cloud sync → Create in Google Drive**. Choose **Sign in with Google**, enter a name for the notebook and review the confirmation. This uploads all local notebooks, including tasks, photos, receipts and trash. One phone can sync with one source at a time. Changing sources leaves the previous cloud copy in place.
3. Wait for a successful sync. On the other phone choose **Cloud sync → Open from Google Drive**. Use the same Google account and select the existing file. **Combine both** also sends the second phone’s local notes to this file.
4. Change a sample task, tap **Sync now** and wait for completion. Sync the other phone, check the task, attach a photo and sync in the other direction. Verify offline reopening, reconnecting, and a PDF receipt. Avoid editing the same page on both phones at once. The newer page wins.

The single-file option requests Google’s `drive.file` scope. It lists only files tagged by Z Note and stores the notebook as a single `.znote.json` file in My Drive. This file is separate from an exported backup or a PC notebook folder. The encoded file limit is 100 MiB, including Base64 overhead. Sync sends a complete file after changes.

Google sign-in uses the iOS OAuth client in `Info.plist` and its reversed URL scheme. Both platforms must use clients from the same Google Cloud project with the Drive API enabled. Google refresh credentials stay in the iPhone Keychain. **Disconnect Google Drive** keeps local notes and the cloud file.

Preview 4 adds **Create notebook in OneDrive** for starting on the phone, bundles Z Note's public Microsoft client ID, improves sign-in failure reporting, and removes Keep awake from the phone app. It retains the shared backup fixes: incomplete photo restores are rejected before replacing notes, photo modification timestamps survive backup, and newer favourites/notebook moves are restored during merges. Existing expense booking dates, custom sidebar-logo and phone-layout work are included. The staged `settings.js` is checked byte-for-byte against the current source.

The simulator smoke test exercises WKWebView storage and image decoding. The separate Windows native-host test is excluded from mobile CI because it launches a Windows executable.

The app's display name is **Z Note Preview**. Its bundle identifier remains `io.github.zweeee.znote.ios`. Apple uses version `2.8.0`, build `6`. The editor displays `2.8.0-preview.6`.

## Build without owning a Mac

Development can continue on Windows. Xcode compilation runs on a Mac, including a hosted macOS runner. The prepared [iOS preview workflow](../.github/workflows/ios-preview.yml) selects Xcode 26.3 and performs unsigned simulator and Release device builds without an Apple membership or signing credentials. Standard GitHub-hosted runners are free for public repositories; private repositories have separate usage allowances. See [GitHub's runner documentation](https://docs.github.com/en/actions/reference/runners/github-hosted-runners).

The workflow automatically runs when reviewed source is pushed to a `mobile-preview/**` branch and the iPhone/shared app or tests change. This allows validation on a source-only preview branch before merging it into the default branch. It uses read-only repository permissions and no signing credentials.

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

Use the protected TestFlight workflow to sign and upload a validated commit. See the [Apple account and signing setup](APPLE-SETUP.md) when configuring another build environment. A signed device build needs the owner's Apple team, certificate and provisioning configuration.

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

Before a public release, validate the release candidate, finish physical-device and authenticated cloud testing, review the donation flow and privacy information for the intended App Store storefronts, and keep the production signing identity under the project owner's control.

Z Note source is MIT licensed. See [iOS component notices](THIRD_PARTY_NOTICES.md) and the shared [third-party credits](../THIRD_PARTY_NOTICES.md).
