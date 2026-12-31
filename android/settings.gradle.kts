pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}
rootProject.name = "igbot-android"
include(":app")
val remote = providers.gradleProperty("pcRemoteDir").orNull ?: "../../pc-remote"
includeBuild(file("$remote/src/android")) {
    dependencySubstitution {
        substitute(module("com.pcremote:core")).using(project(":core"))
    }
}
