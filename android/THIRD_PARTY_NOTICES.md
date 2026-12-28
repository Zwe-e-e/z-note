# Z Note for Android: third-party components

Z Note's own application code is licensed under MIT; the package includes `LICENSE`.
This inventory describes the Android preview's resolved `debugRuntimeClasspath`,
checked for 2.8.0-preview.5. Components retain their original licenses.

| Component | Version | License |
| --- | --- | --- |
| AndroidX WebKit | 1.14.0 | Apache-2.0 |
| AndroidX Annotation / Annotation JVM | 1.8.1 | Apache-2.0 |
| AndroidX Annotation Experimental | 1.4.1 | Apache-2.0 |
| AndroidX Activity | 1.5.1 | Apache-2.0 |
| AndroidX Core | 1.8.0 | Apache-2.0 |
| AndroidX Core KTX | 1.2.0 | Apache-2.0 |
| AndroidX Fragment | 1.5.7 | Apache-2.0 |
| AndroidX Lifecycle Runtime / Common / LiveData Core / ViewModel / ViewModel SavedState | 2.5.1 | Apache-2.0 |
| AndroidX Arch Core Common / Runtime | 2.1.0 | Apache-2.0 |
| AndroidX VersionedParcelable | 1.1.1 | Apache-2.0 |
| AndroidX Collection / Loader | 1.1.0 | Apache-2.0 |
| AndroidX Concurrent Futures / CustomView / Tracing / ViewPager | 1.0.0 | Apache-2.0 |
| AndroidX SavedState | 1.2.0 | Apache-2.0 |
| Guava ListenableFuture | 1.0 | Apache-2.0 |
| Kotlin Standard Library | 1.9.21 | Apache-2.0 |
| Kotlin Coroutines Android / Core / Core JVM / Play Services | 1.8.0 | Apache-2.0 |
| JetBrains Annotations | 23.0.0 | Apache-2.0 |
| JSpecify | 1.0.0 | Apache-2.0 |
| Google Play services Auth | 22.0.0 | Android SDK License |
| Google Play services Auth API Phone | 18.0.2 | Android SDK License |
| Google Play services Auth Base | 18.0.10 | Android SDK License |
| Google Play services Base | 18.5.0 | Android SDK License |
| Google Play services Basement | 18.9.0 | Android SDK License |
| Google Play services FIDO | 20.0.1 | Android SDK License |
| Google Play services Tasks | 18.2.0 | Android SDK License |

AndroidX is developed by the Android Open Source Project and contributors.
Kotlin and JetBrains Annotations are developed by JetBrains and contributors.
JSpecify is developed by the JSpecify authors and contributors. AndroidX
WebKit includes the Apache license in its distributed AAR. The Google Play
services libraries are distributed by Google. Their POM metadata references
the [Android SDK License](https://developer.android.com/studio/terms.html).

The full Apache License, Version 2.0, is included as `APACHE-2.0.txt`.
Keep this notice and the license text when redistributing the Android package.
Recheck this inventory when changing dependencies.

Official component sources and metadata:

- AndroidX: https://android.googlesource.com/platform/frameworks/support/
- AndroidX release notes: https://developer.android.com/jetpack/androidx/releases/webkit
- Kotlin: https://github.com/JetBrains/kotlin
- Kotlin Coroutines: https://github.com/Kotlin/kotlinx.coroutines
- Guava: https://github.com/google/guava
- Google Play services: https://developers.google.com/android/guides/setup
- JetBrains Annotations: https://github.com/JetBrains/java-annotations
- JSpecify: https://github.com/jspecify/jspecify
- Apache License: https://www.apache.org/licenses/LICENSE-2.0

The bundled web application also carries its original `THIRD_PARTY_NOTICES.md`,
including the Mulberry32 algorithm credit. Windows launchers and optional Codex
MCP dependencies described in that desktop inventory are **not** included in the
Android APK. The APK contains no user's notebook, backup or receipt collection.

Android and the installed Android System WebView are platform components supplied
by the device; their terms remain separate. Microsoft OneDrive is an external
service accessed through Microsoft Graph, not a redistributed Microsoft SDK.

Build tools are not included in the APK: Android SDK/Build Tools are used under
Google's SDK terms; Gradle uses Apache-2.0; Microsoft Build of OpenJDK 17 uses
GPLv2 with the Classpath Exception and its bundled third-party notices. The
Gradle wrapper in this source tree is part of Gradle and retains its Apache-2.0
copyright/license comments. These build-tool terms do not replace Z Note's MIT
license or the licenses of its runtime components.
