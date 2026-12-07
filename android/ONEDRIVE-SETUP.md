# Set up built-in OneDrive sync for Z Note Android

Z Note Android uses Microsoft Graph to sync the same **Z Note notebook** folder used by the Windows version. You sign in in your normal browser, then choose the notebook folder inside OneDrive. The app keeps a local notebook so you can keep writing offline and sync later.

Preview 4 (`2.8.0-preview.4`, Android version code `2080004`) bundles Z Note's public Microsoft client ID `1d1e8546-1f28-4767-87e1-3664975237a5`. Ordinary users just sign in; they do not need an Azure subscription or their own application registration. **Change Microsoft app setup** remains available for custom registrations, and existing overrides are retained. The application ID is public configuration, not a password. **Do not create or embed a client secret in the APK.**

## Start a notebook on the phone

1. In **OneDrive & this phone**, choose **Create notebook in OneDrive** and sign in with Microsoft.
2. Choose a parent folder in your own OneDrive (the OneDrive root is allowed for creation) and enter a new container name, such as **My Z Note**. Z Note does not reuse an existing folder with that name.
3. Confirm the initial upload. Z Note creates **My Z Note / Z Note notebook**, with `pages`, `images` and `deleted` directories, and uploads all current phone pages, photos, receipts and deletion records. Notes created before connecting are included.
4. Wait for success before switching devices. The notebook connection is saved only after the entire initial upload succeeds.
5. On the PC, let Windows OneDrive download the new folder, then choose **Open existing notebook** in Z Note and select **Z Note notebook** or its **My Z Note** parent. Choose **Combine both** if the PC already has notes you want to keep.

If creation or an upload fails, the phone's data and previous notebook connection remain intact. Any partial new cloud folder is kept for inspection and recovery; Z Note does not delete or silently reuse it. Retry creation with a different new name. An uncertain creation response is not automatically repeated.

## Connect the existing notebook

1. On the PC, save a Z Note JSON backup and use a separate notebook copy for the first test. Press **Sync** and wait for the Windows OneDrive app to finish uploading the notebook files.
2. On Android, choose **Open existing notebook**, sign in to the **same OneDrive account**, browse to your notebook, and select **Z Note notebook** itself or its parent folder.
3. Confirm the folder. On a new installation, the existing notes replace the example notebook. When the phone already has your own notes, use **Combine both** to keep them.
4. Check that notes, pictures, receipts and task completion states appear, then sync before switching devices again. Test changes in both directions and verify JSON backup/restore before using the main notebook.

The Windows drive letter is not used on Android. A PC location such as `E:\One Drive\OneDrive - Company\Z Note\Z Note notebook` corresponds to the folder **Z Note / Z Note notebook** inside that OneDrive account.

This first implementation supports ordinary folders in the signed-in user's OneDrive. Shared shortcuts, SharePoint libraries outside that drive, and additional shared drives are not supported. If a folder is missing from the picker, confirm that it belongs to the signed-in account and is not a shortcut to another drive. Work accounts may require their organization's approval.

## Maintainers: configure the Microsoft application

This section is for maintainers and people building with their own registration. The bundled Z Note registration is shared by Android and iPhone; ordinary users can skip these steps.

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com/) and select **Entra ID → App registrations → New registration**.
2. Give the registration a clear name, such as **Z Note**. The same registration can serve the Android and iPhone apps.
3. For an app other people can use, select **Accounts in any organizational directory and personal Microsoft accounts**. This corresponds to `AzureADandPersonalMicrosoftAccount` in the manifest.
4. Register the app, then copy its **Application (client) ID** from **Overview**.
5. Under **Authentication → Add a platform → Mobile and desktop applications**, add these custom redirect URIs exactly, keeping both entries:

   ```text
   io.github.zweeee.znote://auth
   io.github.zweeee.znote.ios://auth
   ```

   The first is Android; the second is iPhone. These clients implement the OAuth protocol directly, so use **Mobile and desktop applications** for these callbacks.

6. Under **API permissions → Add a permission**, add **Microsoft Graph → Delegated permissions → Files.ReadWrite** and `offline_access`. The sign-in request uses `offline_access` so the app can renew its session. Application permissions and a client secret are not needed.
7. If your tenant requires administrator consent, ask its administrator to review and approve the registration. Registering an app does not override your employer's data-access policies.
8. Set the Android `onedrive_client_id` string resource to the public Application (client) ID for distributed builds, or use **Change Microsoft app setup** in Z Note for a local override. Sign in with Microsoft and return to Z Note.

Keep the registration, redirect URIs and application ID stable across app updates. Configure iPhone builds with the matching public client ID as described in the [iPhone maintainer guide](../ios/ONEDRIVE-SETUP.md#maintainers-configure-the-microsoft-application).

Microsoft may change the portal labels; use its [application registration guide](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app) and [redirect URI documentation](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url) if the menus differ.

## Notes, updates and conflicts

- Install a newer APK signed with the same application key over the existing app to retain its local notes. **Uninstalling the app or clearing its storage removes its local notebook and sign-in.** Keep a synced copy or JSON backup before doing either.
- Saving to OneDrive is separate from saving on the phone. Offline edits remain on the phone until a successful sync.
- Keep awake is not offered on phones. The phone uses its normal screen sleep, and sync takes place while Z Note is open; background sync is not promised.
- The notebook format stays compatible with Z Note for Windows: page JSON files, image/receipt files, and deletion records.
- The native client checks the remote file version before uploading, sends conditional request headers and stops when OneDrive reports a conflict. If an upload response is lost, it does not blindly repeat that upload; sync again to read the remote result.
- The existing notebook merge rule is still **the most recently changed page wins**. It is not a collaborative text editor. Sync each device before and after editing, and avoid editing the same page simultaneously on different devices.
- The Android transfer limit is **100 MB per file**. This includes a single image, receipt, or page JSON. Smaller receipt images will sync faster.
- Folder access is scoped in the app to the folder you select. Microsoft's delegated `Files.ReadWrite` consent itself permits access to the signed-in user's files; it is broader than the selected folder. The app does not claim Microsoft grants a folder-only scope.

Refresh tokens are encrypted with an Android Keystore key. Access tokens stay in native memory. Tokens, authorization codes, temporary download URLs and client secrets are never sent to the note editor or written to logs. Signing out removes the app's saved refresh token and selected folder capabilities; it does not erase your local notes or sign you out of Microsoft in your browser.

## Validation status

The preview 4 APK has been built locally; debug compilation, lint, 86 native validation checks, signature verification and checks for 40 packaged assets passed. See [README](README.md) for build evidence and separately labelled historical results. These offline checks do not establish real-account behavior. End-to-end sign-in, folder creation/open, two-device sync, interrupted upload and organization-consent tests must also be completed before calling cloud sync production-ready. Do not use the only copy of an important notebook for that first test; use a backed-up test notebook.

Technical references: [OAuth authorization code flow and PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow), [Graph permissions](https://learn.microsoft.com/en-us/graph/permissions-reference), [download file contents](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content?view=graph-rest-1.0), [upload file contents](https://learn.microsoft.com/en-us/graph/api/driveitem-put-content?view=graph-rest-1.0).
