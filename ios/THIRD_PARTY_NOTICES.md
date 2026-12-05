# iPhone components and notices

Z Note's shared application code and its iPhone-specific source are distributed under the repository's [MIT license](../LICENSE). Keep that license and the [shared component credits](../THIRD_PARTY_NOTICES.md) with a source distribution. The shared credits include the Mulberry32 algorithm used for board rendering.

The initial iPhone project uses Apple's UIKit, WebKit, AuthenticationServices, Foundation, Security and CryptoKit frameworks. These are platform components supplied through Apple's SDKs and operating system; they are not relicensed under Z Note's MIT license. The project does not bundle Microsoft's MSAL SDK, an embedded browser binary, a payment SDK or a third-party Swift package.

Microsoft sign-in and OneDrive use Microsoft's hosted identity and Graph services. Using those services is separate from the application-code license. The Microsoft application client ID is public configuration, not a secret or a paid-library license key.

Xcode, its SDKs and signing/distribution services retain Apple's terms. Node.js and GitHub Actions are build tools/services and are not included in the iPhone app. Repository workflows reference official `actions/checkout`, `actions/setup-node` and `actions/upload-artifact` actions only; their own repositories contain their licenses. They do not become runtime dependencies of Z Note.

The file-staging script copies only application assets and the selected license/notice files into the iPhone project. AndroidX, the Windows launcher and the optional Codex MCP plugin are not included in this iPhone bundle. If runtime dependencies are added later, update this inventory and retain their required license notices.
