# Z Note for iPhone and iPad — 2.8.0

Z Note runs on iOS 16 or newer. Use the editor offline or connect Google Drive. A single notebook file works across Windows, Android and iOS. On iOS you can also open a desktop notebook folder in Drive.

## Sync one notebook file across devices

1. Back up each device first using **Sync & backup → Download backup**. During testing, use a Google account on the OAuth test-user list. Try sample notes before connecting a personal notebook.
2. On the device with your current notes, select **Save on Google Drive**. Sign in, name your notebook and review the confirmation. This uploads all notebooks on that device, including tasks, photos, receipts and trash.
3. Wait for the upload to finish. On the other device, select **Sync & backup → Open from existing folder → Open from Google Drive**. Use the same Google account and select the file you just saved. **Combine both** also sends the second device’s local notes to that file.
4. Edit a sample note, tap **Sync now** and wait. Sync the other device before editing there. If you edit a page on two devices between syncs, the newer whole-page revision wins.

This connection uses Google’s `drive.file` scope and a single `.znote.json` file in My Drive. Z Note lists only files it has tagged. A downloaded backup and an ordinary folder are separate formats. The encoded file limit is 100 MiB, including Base64 overhead. Sync transmits the complete file after changes.

## Open an existing desktop notebook folder on iPhone

1. Back up both devices. Make sure the folder named **Z Note notebook** sits directly in My Drive and contains the `pages`, `images` and `deleted` subfolders. Keep the original backup separate.
2. Make sure desktop Z Note syncs that same folder. Wait for the PC upload to finish.
3. On iPhone select **Sync & backup → Open from existing folder → Open PC folder in Google Drive**. Review the additional access request, sign in and confirm the location. Use **Combine both** only if you want this phone's local data in that folder too.
4. Test with a sample page, photo and receipt. Check both sync directions and verify that the notebook is available offline after restarting the app.

The extra sign-in requests Google's [restricted Drive scope](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) because desktop-created files need ongoing read and write access. It grants the ability to view, change and delete all Drive files. The iOS folder client limits discovery to the named notebook in My Drive, pins its folder IDs, and only transfers recognized notebook records. It keeps the grant separate from the limited phone-to-phone connection. Use a listed OAuth tester during development. Review Google's verification requirements before public distribution.

Wait for each sync before editing on the other device. Pages use the newer whole-page revision. Sync checks Drive revisions and uses conditional writes where available. Concurrent final writes can still race, and multi-file changes may take several syncs. Keep independent backups. Each individual file is limited to 100 MiB.

## Updating from an earlier build

Install the update over the existing app. If your previous version used OneDrive, finish syncing and download a backup before updating. The new app retires that sign-in and clears its saved credentials on this device. It preserves local notes and leaves your old cloud files untouched. It does not copy anything to Google automatically. Verify your local notes and attachments, then choose **Save on Google Drive** if you want to upload them.

Google sign-in uses the iOS OAuth client in `Info.plist` and its reversed URL scheme. Both platforms need clients from the same Google Cloud project with the Drive API enabled. Google refresh credentials stay in the iPhone Keychain. **More sync options → Disconnect Google Drive** keeps local notes and the cloud file.

The app's display name is **Z Note**. Its bundle identifier remains `io.github.zweeee.znote.ios`. This project targets version `2.8.0`, build `8`.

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

## iPhone behavior

- Notes, tasks, priorities, boards, budgets and receipt attachments use the shared editor.
- The notebook drawer and touch controls use the phone layout.
- File/photo selection uses iOS pickers. **Add image** imports an image; it does not capture another app's screen.
- Backup export uses the iOS document picker. A cancelled export must not be reported as a saved backup.
- Keep awake is not offered on phones; the phone controls its normal screen sleep. Background synchronization is not promised.
- The Windows helper, Codex installer and Windows automatic updater are not included.
- Cloud files and exports are limited to 100 MiB each.

Before a public release, verify an upgrade from the previous build, interrupted uploads, conflicts, and authenticated sync on physical devices. Review the privacy disclosures and keep the signing identity under the project owner's control.

Z Note source is MIT licensed. See [iOS component notices](THIRD_PARTY_NOTICES.md) and the shared [third-party credits](../THIRD_PARTY_NOTICES.md).
