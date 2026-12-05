# Prepare Apple signing and TestFlight

You can prepare Z Note's source and run an unsigned simulator build before buying a membership. To distribute this iPhone app through TestFlight or the App Store, use an Apple Developer Program account. Apple's listed fee is **US$99 per year**, with local pricing where available. Z Note itself can remain free and MIT licensed. See [Apple's program and enrollment information](https://developer.apple.com/help/account/membership/program-enrollment/).

## Choose the account owner

- **Individual:** suitable when publishing Z Note personally. Apple displays the account holder's legal name as the App Store seller.
- **Organization:** use a qualifying legal entity that you are authorized to represent. Apple verifies it and generally requires its D-U-N-S number. A GitHub organization such as `Zwe-e-e` does not by itself create a legal entity or an Apple organization membership.

Apple explains the [enrollment requirements](https://developer.apple.com/programs/enroll/). Choose the owner deliberately so the app's signing identity can remain stable.

## Enroll when ready

1. Open [Apple Developer enrollment](https://developer.apple.com/programs/enroll/) using the Apple Account that will own Z Note.
2. Enable two-factor authentication if Apple requires it and follow its identity-verification steps.
3. Choose the appropriate individual or organization enrollment.
4. Personally review Apple's agreement, confirm the local annual price and complete the purchase. Keep passwords, payment details and identity documents in Apple's own flow.

Membership approval is separate from application development. Purchasing it does not automatically create a signed app or guarantee App Review approval.

## After membership is active

The next setup work is to register the stable bundle identifier `io.github.zweeee.znote.ios`, configure signing for that Apple team and create the Z Note app record in App Store Connect. The display name can be adjusted without changing this bundle identifier. Keep certificates and private signing keys out of the public repository; they must be configured through the selected build service's secret storage when signed builds are enabled.

The supplied workflow only validates an unsigned simulator build. It does not collect credentials. The signed-build setup and TestFlight upload will be prepared separately after the account exists and the simulator build passes.

For local Mac builds, `scripts/build-ios.sh archive` requires `DEVELOPMENT_TEAM` and matching signing credentials/provisioning already configured on that Mac. It creates an Xcode archive, not an installable download or an uploaded TestFlight build. Do not assume the archive is usable until its signing and export have been verified.

## First TestFlight preview

Upload a signed, validated build to App Store Connect, complete the test information, then invite testers through TestFlight. External testing can require Apple's review. TestFlight builds are available for up to 90 days; a lasting public release uses the App Store. See [Apple's TestFlight overview](https://developer.apple.com/testflight/) and [tester instructions](https://testflight.apple.com/).

Before submission, verify backup/restore, OneDrive sign-in and sync, app updates preserving notes, and iPhone photo/receipt imports. Review the existing donation buttons and the app's privacy declarations against [Apple's App Review Guidelines](https://developer.apple.com/app-store/review/guidelines/); payment rules vary by storefront. No App Store approval is implied by this source preparation.
