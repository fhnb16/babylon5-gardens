# Methods the page calls through window.GardensAndroid (StationView.Bridge) are looked up by
# name via reflection from JavaScript: they must keep their names and signatures.
-keepattributes JavascriptInterface
-keep class io.github.fhnb16.babylon5gardens.StationView$Bridge {
    @android.webkit.JavascriptInterface <methods>;
}
-keepclassmembers class * {
    @android.webkit.JavascriptInterface <methods>;
}

# Keep stack traces readable in logcat.
-keepattributes SourceFile,LineNumberTable
