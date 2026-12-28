# Z Note mobile 2.8.0

The first screen, the sidebar and **Style & data** now offer the same five Sync & backup actions as Windows. Choose **Use this phone for now** for offline editing.

| Action | On iPhone, iPad and Android |
| --- | --- |
| Download backup | Export your notebooks, pages, photos, receipts and trash in one JSON file. Keep it private. |
| Restore from backup | Back up current notes first. If connected, choose **More sync options → Stop syncing on this device**, then select a JSON backup. Review the choice to merge or replace. |
| Open from existing folder | Open a Z Note file on Google Drive. iOS also offers a copied PC notebook folder in My Drive with a separate full Drive permission. |
| Save to local folder | Pick a location for a restorable JSON copy. Save again to capture later edits. This leaves any cloud connection unchanged. |
| Save on Google Drive | Create a notebook file, or sync the Google Drive notebook already connected. Google sign-in currently requires an approved test account. |

For a file saved on Windows, wait for sync to finish. On the phone, choose **Open from existing folder → Open from Google Drive**. Use the same account and file. Sync before switching devices. If the same page changes on two devices, the newer version wins.

## Moving from an earlier mobile test

Build 8 uses Google Drive for cloud sync. Before upgrading, finish any pending sync on the older version and download a backup. If you used OneDrive, your existing files there stay in place. The upgrade disconnects that link and keeps the notebook already saved on this device. Nothing is uploaded to Google automatically. Check that your pages and attachments are present before choosing **Save on Google Drive**. If another device has a newer copy, back it up and restore it first.

## Building and testing

The Android and iOS projects use the shared application files in this branch. The Windows desktop download and its updater stay on the main branch. Use the platform stores for mobile builds. The GitHub source archive is for developers.

Run the shared Node tests with Node 24. The iOS validation workflow skips the Windows-only native host suite and runs the Swift checks, simulator storage checks and an unsigned device build on macOS. Simulator screenshots use sample notes. Store signing and upload are separate protected steps. The Android app targets API 36 and builds with the Gradle wrapper in android. Release signing needs the developer's existing upload key outside the checkout. Never include credentials, personal backups or a notebook directory in a release.
