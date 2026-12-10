<!-- install -->
## Installing EducUp Chat

**Windows.** The installer is unsigned. If SmartScreen shows **Windows protected your PC**, select **More info**, then **Run anyway**. The installer downloads Microsoft Edge WebView2 if the runtime is missing, so keep an internet connection available during installation.

**macOS.** The app is ad-hoc signed and ships without Apple notarization. Move EducUp Chat to Applications, right-click it, then choose **Open**. If macOS blocks the launch, open **System Settings → Privacy & Security → Open Anyway**. After verifying the package's SHA-256, you can also remove its quarantine flag with `xattr -d com.apple.quarantine "/Applications/EducUp Chat.app"`.

**Linux.** Install the `.deb` with `sudo apt install ./<filename>.deb` or make the AppImage executable and run it.
