// Builds a signed release APK of the phone app: `npm run mobil:apk`.
//
// The keystore and its passwords come only from environment variables, so
// nothing secret is ever written to the repository or printed:
//   ARGOS_KEYSTORE           path to the .jks / .keystore file
//   ARGOS_KEYSTORE_PASSWORD  keystore password
//   ARGOS_KEY_ALIAS          key alias inside the keystore
//   ARGOS_KEY_PASSWORD       key password
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const androidDir = join(root, "mobile", "android");
const windows = process.platform === "win32";

const REQUIRED = ["ARGOS_KEYSTORE", "ARGOS_KEYSTORE_PASSWORD", "ARGOS_KEY_ALIAS", "ARGOS_KEY_PASSWORD"];
const missing = REQUIRED.filter((name) => !process.env[name]);
if (missing.length > 0) {
  console.error(`Missing environment variables: ${missing.join(", ")}`);
  console.error("See mobile/README.md, section \"Release APK\".");
  process.exit(1);
}
const keystore = resolve(process.env.ARGOS_KEYSTORE!);
if (!existsSync(keystore)) {
  console.error(`ARGOS_KEYSTORE does not point to a file: ${keystore}`);
  process.exit(1);
}

/**
 * Android Gradle Plugin 8 needs Java 17+, and this Gradle version runs on
 * Java 17 or 21. Prefer an installed JDK 21/17, then Android Studio's JBR,
 * then JAVA_HOME.
 */
function javaHome(): string | undefined {
  const javaExe = windows ? "java.exe" : "java";
  const candidates: string[] = [];
  const adoptium = windows ? "C:/Program Files/Eclipse Adoptium" : "/usr/lib/jvm";
  if (existsSync(adoptium)) {
    const jdks = readdirSync(adoptium).filter((name) => /(jdk-?|java-)(21|17)/.test(name)).sort().reverse();
    candidates.push(...jdks.map((name) => join(adoptium, name)));
  }
  candidates.push(
    ...(windows
      ? ["C:/Program Files/Android/Android Studio/jbr"]
      : ["/Applications/Android Studio.app/Contents/jbr/Contents/Home", "/opt/android-studio/jbr"]),
  );
  return candidates.find((dir) => existsSync(join(dir, "bin", javaExe))) ?? process.env.JAVA_HOME;
}

/** ANDROID_HOME, or the SDK where Android Studio installs it when local.properties does not name one. */
function androidHome(): string | undefined {
  if (process.env.ANDROID_HOME || existsSync(join(androidDir, "local.properties"))) return process.env.ANDROID_HOME;
  const home = process.env.HOME ?? process.env.USERPROFILE ?? "";
  const guess = windows
    ? join(process.env.LOCALAPPDATA ?? "", "Android", "Sdk")
    : join(home, process.platform === "darwin" ? "Library/Android/sdk" : "Android/Sdk");
  return existsSync(guess) ? guess : undefined;
}

function run(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = process.env): void {
  const quoted = windows && command.includes(" ") ? `"${command}"` : command;
  // One command string: the arguments here are fixed words, nothing user-supplied.
  const result = windows
    ? spawnSync([quoted, ...args].join(" "), { cwd, env, stdio: "inherit", shell: true })
    : spawnSync(command, args, { cwd, env, stdio: "inherit" });
  if (result.status !== 0) {
    console.error(`Failed: ${command} ${args.join(" ")}`);
    process.exit(result.status ?? 1);
  }
}

run("npm", ["run", "mobil:build"], root);
// Full path: Windows may be set not to run programs from the current folder.
run(join(androidDir, windows ? "gradlew.bat" : "gradlew"), ["assembleRelease"], androidDir, {
  ...process.env,
  ARGOS_KEYSTORE: keystore,
  JAVA_HOME: javaHome(),
  ANDROID_HOME: androidHome(),
});

const built = join(androidDir, "app", "build", "outputs", "apk", "release", "app-release.apk");
if (!existsSync(built)) {
  console.error(`Gradle finished but ${built} is missing (is the release build signed?).`);
  process.exit(1);
}
const version = (JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { version: string }).version;
const outDir = join(root, "mobile", "release");
mkdirSync(outDir, { recursive: true });
const target = join(outDir, `argos-${version}.apk`);
copyFileSync(built, target);
console.log(`\nSigned APK: ${target}`);
