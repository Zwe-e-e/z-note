# Z Note for Android

Android 2.8.0 build 2080008 uses Google Drive for optional cloud sync. Choose **Use this phone for now** on the welcome screen to work offline without an account.

## Save and open a notebook

1. Choose **Sync & backup → Download backup** to keep a separate copy before connecting a cloud account.
2. To start a file, choose **Save on Google Drive**, sign in with an approved Google account and give the file a unique name. **Create and sync** uploads all notebooks on this device, including attachments and trash.
3. On another device, use **Open from existing folder → Open from Google Drive**. Choose the same account and the Z Note file created in step 2. Android uses the single-file format. If your original notebook is a PC folder, save it as a Google Drive notebook in the Windows app first.
4. Choose **Sync now** before switching devices. When two devices change the same page, the newer version wins. Keep backups before combining data or editing offline.

**Save to local folder** exports a snapshot. To restore a backup, stop syncing first under **More sync options**. Keep backup files private.

## Upgrading from an earlier build

Before upgrading, sync your previous cloud notebook on the device with the latest changes and save a backup. Install the update over the existing app. Uninstalling or clearing storage can erase local notes.

This update retires OneDrive. It removes the previous account connection on the device and leaves local notes and cloud files in place. It does not automatically copy anything to Google Drive. Confirm the local copy includes your latest changes before choosing **Save on Google Drive**. If notes exist only in the old cloud folder, open it on the PC and make a backup there.

## Build and test

The Android application ID remains `io.github.zweeee.znote`. Android uses the Google Play services authorization client with the `drive.file` scope. Google Play tester membership and permission to use a Google OAuth project in testing are separate.

Use JDK 17 and Android SDK 36. Run `node --test tests/android-bridge.test.cjs` from the repository root. For a Play bundle, the existing Windows maintainer script `scripts/build-android-play.ps1` requires the original private upload key, the configured local SDK and the matching Google Play signing identity. Keep private signing files outside the repository.

Verify upgrades, login, conflict handling, offline reopen, attachments and backup restore on a real Android phone with sample data before release.
