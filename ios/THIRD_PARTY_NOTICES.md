# iPhone components and notices

Z Note's shared application code and its iPhone-specific source are distributed under the repository's [MIT license](../LICENSE). Keep that license and the [shared component credits](../THIRD_PARTY_NOTICES.md) with a source distribution. The shared credits include the Mulberry32 algorithm used for board rendering.

The iPhone project uses Apple's UIKit, WebKit, AuthenticationServices, Foundation, Security and CryptoKit frameworks. Apple's SDK and operating system terms apply to those components. Z Note includes no third-party Swift package or payment SDK.

Optional sync uses Google's hosted OAuth and Drive services under their respective terms. The Google OAuth client ID and callback URL are public configuration.

Xcode, its SDKs and signing/distribution services retain Apple's terms. Node.js and GitHub Actions are build tools/services and are not included in the iPhone app. Repository workflows reference official `actions/checkout`, `actions/setup-node` and `actions/upload-artifact` actions only; their own repositories contain their licenses. They do not become runtime dependencies of Z Note.

The file-staging script copies only application assets and the selected license/notice files into the iPhone project. AndroidX, the Windows launcher and the optional Codex MCP plugin are not included in this iPhone bundle. If runtime dependencies are added later, update this inventory and retain their required license notices.
