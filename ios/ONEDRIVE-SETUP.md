# Connect the iPhone app to OneDrive

Z Note for iPhone is designed to read and sync the same notebook folder used by the PC and Android apps. Preview 3 completed Xcode simulator and Release validation and TestFlight distribution. Preview 4 (`2.8.0-preview.4`, Apple build 4) is prepared locally; its Mac build and authenticated phone-to-PC sync tests are still pending. Use a copy of a backed-up notebook for the first test.

Preview 4 bundles Z Note's public Microsoft client ID `1d1e8546-1f28-4767-87e1-3664975237a5`. Ordinary users do not need an Azure subscription or their own app registration: choose a OneDrive action in Z Note and sign in with Microsoft. A work account may still require its organization's approval. **Change Microsoft app setup** remains available for custom registrations; an existing override is retained.

## Start a notebook on the phone

1. In **OneDrive & this phone**, choose **Create notebook in OneDrive** and sign in with Microsoft.
2. Choose a parent folder in your own OneDrive (the OneDrive root is allowed for creation) and enter a new container name, such as **My Z Note**. An existing folder with that name is not reused.
3. Confirm the initial upload. Z Note creates **My Z Note / Z Note notebook**, with its `pages`, `images` and `deleted` directories, and uploads all current phone pages, photos, receipts and deletion records. This includes notes you made before connecting OneDrive.
4. Wait for success before switching devices. The notebook connection is saved only after the initial upload finishes.
5. On the PC, let Windows OneDrive download the new folder. In Z Note, use **Open existing notebook** and select **Z Note notebook** or its **My Z Note** parent. If the PC already contains notes to keep, choose **Combine both**.

If creation or upload fails, local phone data and the previous notebook connection are preserved. Any partial new cloud folder stays in OneDrive for inspection and recovery; Z Note does not delete it or silently reuse it. Retry creation with a different new name. An uncertain creation response is not automatically repeated.

## Connect an existing PC notebook

1. On the PC, download a Z Note JSON backup. Make a separate test copy of the notebook folder.
2. Press **Sync** on the PC and wait for the Windows OneDrive client to finish uploading.
3. On the iPhone preview, choose **Open existing notebook**, sign in with the same Microsoft account, then select the test notebook or its parent folder. Choose **Combine both** if the phone already contains notes you want to keep.
4. Check that notes, task completion states, photos and receipts appear. Add a clearly labelled test task, sync, then confirm it appears on the PC after Windows OneDrive has downloaded the change and Z Note has synced.
5. Repeat in the other direction and verify JSON backup/restore before using the main notebook.

A Windows path such as `E:\One Drive\OneDrive - Company\Z Note\Z Note notebook` is represented on the phone by its OneDrive folder location. The phone does not need the same drive letter or local Windows path.

## Maintainers: configure the Microsoft application

This section is for maintainers and people building with their own registration. The existing Z Note Microsoft application registration is shared by the mobile platforms. For a different registration, follow the [Android maintainer guide](../android/ONEDRIVE-SETUP.md#maintainers-configure-the-microsoft-application) first. Keep the Android callback in place and add the iPhone callback as another URI.

1. Open the [Microsoft Entra admin center](https://entra.microsoft.com/) and select the Z Note application under **App registrations**.
2. For a public app serving both personal and work accounts, its supported account types must include **accounts in any organizational directory and personal Microsoft accounts**.
3. Under **Authentication → Add a platform → Mobile and desktop applications**, add this custom redirect URI:

   ```text
   io.github.zweeee.znote.ios://auth
   ```

4. Configure **Microsoft Graph → Delegated permissions → Files.ReadWrite**. The authorization request also asks for `offline_access` to renew the connection.
5. Configure the public **Application (client) ID** using the `OneDriveClientID` value in the iPhone app's `Info.plist`, or use **Change Microsoft app setup** in Z Note for a local override. Keep the registration and redirect URI stable across updates. Do not create or embed a client secret.
6. If the organization requires administrator approval, have its administrator review the requested permission. App registration does not bypass organizational policy.

This client uses an authorization-code flow with PKCE and the system authentication session. It does not use MSAL's broker-specific redirect URI. Microsoft documents [native app registration](https://learn.microsoft.com/en-us/entra/identity-platform/quickstart-register-app), [redirect URI configuration](https://learn.microsoft.com/en-us/entra/identity-platform/reply-url), and [authorization code flow with PKCE](https://learn.microsoft.com/en-us/entra/identity-platform/v2-oauth2-auth-code-flow).

The `Files.ReadWrite` permission applies to the signed-in user's files. Z Note limits operations in its own code to the notebook folder the user selects; Microsoft does not grant a folder-only permission through that scope. See [Microsoft Graph permissions](https://learn.microsoft.com/en-us/graph/permissions-reference#filesreadwrite).

## Sync behavior and limits

- The notebook uses the existing `pages`, `images` and `deleted` directories.
- Offline changes stay on the phone until sync succeeds. Sync happens while the app is open.
- Keep awake is not offered on phones. The phone uses its normal screen sleep; background sync is not promised.
- The most recently changed page wins when two devices change the same page. Sync before and after switching devices; simultaneous page editing is not a collaborative merge.
- Version checks and conditional requests are intended to stop detected concurrent changes. A network failure during an upload must not cause an automatic blind retry. These cases still require authenticated integration tests.
- The preview supports ordinary folders in the signed-in user's OneDrive. Shared shortcuts and additional SharePoint libraries are not supported.
- Individual cloud files are limited to 100 MB.

The native layer stores the refresh token in the iOS Keychain. Tokens and authorization codes are not part of notebook files or backups and are not passed to the note editor. Signing out removes the app's connection while retaining locally saved notes. Sign in again when changing phones.
