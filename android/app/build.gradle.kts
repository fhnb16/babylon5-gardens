import javax.inject.Inject

plugins { id("com.android.application") }

val webRoot = rootDir.parentFile
val sourceVersion = file("$webRoot/js/version.js")
val gameVersion = Regex("""export const VERSION = '([0-9]+\.[0-9]+\.[0-9]+)'""")
    .find(sourceVersion.readText())!!.groupValues[1]
val parts = gameVersion.split(".").map(String::toInt)
require(parts[1] < 1000 && parts[2] < 1000)
val keystorePath = providers.environmentVariable("ANDROID_KEYSTORE_PATH")

// dist/ -> build/generated/webAssets/<variant>, minus files the WebView app never uses.
// dist/ itself is not modified (the same build serves the PWA).
abstract class PrepareWebAssets : DefaultTask() {
    @get:InputDirectory
    @get:PathSensitive(PathSensitivity.RELATIVE)
    abstract val dist: DirectoryProperty

    @get:OutputDirectory
    abstract val out: DirectoryProperty

    @get:Inject
    abstract val fs: FileSystemOperations

    @TaskAction
    fun prepare() {
        require(dist.get().file("index.html").asFile.isFile) { "Run npm run build before assembling the APK" }
        fs.sync {
            from(dist)
            into(out)
            // The service worker is never registered inside the app (window.GardensAndroid exists).
            exclude("sw.js", "manifest.webmanifest")
            // Large OIDN weights; the web app falls back to rt_hdr_alb_nrm_small.tza.
            exclude("oidn/rt_hdr_alb_nrm.tza")
        }
    }
}

android {
    namespace = "io.github.fhnb16.babylon5gardens"
    compileSdk = 34
    defaultConfig {
        applicationId = "io.github.fhnb16.babylon5gardens"
        minSdk = 26
        targetSdk = 34
        versionName = gameVersion
        versionCode = parts[0] * 1000000 + parts[1] * 1000 + parts[2]
    }
    androidResources {
        // Assets are read on every start: stored (uncompressed) entries are mapped, not inflated.
        noCompress += listOf("js", "mjs", "wasm", "tza", "json", "webmanifest")
    }
    if (keystorePath.isPresent) {
        signingConfigs.create("distribution") {
            storeFile = file(keystorePath.get())
            storePassword = providers.environmentVariable("ANDROID_KEYSTORE_PASSWORD").get()
            keyAlias = providers.environmentVariable("ANDROID_KEY_ALIAS").get()
            keyPassword = providers.environmentVariable("ANDROID_KEY_PASSWORD").get()
        }
        buildTypes.getByName("release").signingConfig = signingConfigs.getByName("distribution")
    }
    buildTypes.getByName("debug").applicationIdSuffix = ".debug"
    buildTypes.getByName("release").apply {
        isMinifyEnabled = true
        isShrinkResources = true
        proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
    }
}

androidComponents.onVariants { variant ->
    val prepare = tasks.register<PrepareWebAssets>("prepare${variant.name.replaceFirstChar(Char::uppercase)}WebAssets") {
        dist.set(webRoot.resolve("dist"))
    }
    variant.sources.assets?.addGeneratedSourceDirectory(prepare, PrepareWebAssets::out)
}
tasks.named("preBuild") {
    doFirst { require(webRoot.resolve("dist/index.html").isFile) { "Run npm run build before assembling the APK" } }
}

dependencies { implementation("androidx.webkit:webkit:1.9.0") }
