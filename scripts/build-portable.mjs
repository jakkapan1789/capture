/**
 * Assemble a portable Windows build: a folder that runs from wherever it is
 * unzipped, with no installer and no writes outside the user's own data folder.
 *
 * There is no Tauri bundle target for this. `tauri build --no-bundle` leaves a
 * finished `crab.exe` in `target/release` - the frontend is compiled into it, so
 * the only thing missing beside it is `THIRD-PARTY-NOTICES.md`, which the About
 * dialog resolves through `BaseDirectory::Resource`. On Windows that resolves to
 * the directory the executable sits in, which is exactly where the installers
 * put it too; copying it next to the exe is what makes About work here.
 *
 *   node scripts/build-portable.mjs
 *   node scripts/build-portable.mjs --target x86_64-pc-windows-msvc
 *   node scripts/build-portable.mjs --skip-build --target x86_64-pc-windows-msvc
 *
 * `--skip-build` assembles from whatever `tauri build` already produced, which
 * is what CI wants: the release workflow has just built the same executable to
 * make the .msi, and building it a second time would cost minutes for an
 * identical file.
 *
 * The build step itself only runs on Windows. This project cannot be
 * cross-compiled from macOS - `xcap` and WebView2 both need the MSVC toolchain -
 * so on any other platform the script says so and stops rather than producing
 * something that looks like a Windows build and is not. Assembling is pure file
 * copying and is allowed anywhere, so `--skip-build` still works off-Windows.
 */

import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(ROOT, "src-tauri", "tauri.conf.json");
const NOTICES = join(ROOT, "THIRD-PARTY-NOTICES.md");

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const targetIndex = args.indexOf("--target");
const target = targetIndex === -1 ? null : args[targetIndex + 1];

if (targetIndex !== -1 && !target) fail("--target needs a triple, e.g. x86_64-pc-windows-msvc");

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const { productName, version } = config;

// The arch in the folder name comes from the target triple when one was given,
// so a build named x64 really is x64. Without a triple the build is whatever the
// host is, and on the Windows machines this ships to that is always x86_64.
const arch = target ? target.split("-")[0].replace("x86_64", "x64") : "x64";
const name = `${productName}-${version}-portable-${arch}`;

const outRoot = join(ROOT, "src-tauri", "target", "portable");
const stage = join(outRoot, name);
const zip = join(outRoot, `${name}.zip`);

if (!skipBuild) {
  if (process.platform !== "win32") {
    fail(
      "a Windows build has to run on Windows - this project cannot be cross-compiled.\n" +
        "Run it there, or from the Actions tab: the Build installers workflow uploads\n" +
        "the portable zip alongside the .msi. To assemble one from an executable that\n" +
        "already exists, pass --skip-build.",
    );
  }

  const build = ["tauri", "build", "--no-bundle", ...(target ? ["--target", target] : [])];
  console.log(`> npx ${build.join(" ")}`);
  const result = spawnSync("npx", build, { cwd: ROOT, stdio: "inherit", shell: true });
  if (result.status !== 0) fail("tauri build failed");
}

// Cargo names the executable after the crate; the bundlers are what rename it to
// the product name. Both spellings are looked for so this keeps working if
// `mainBinaryName` is ever set.
const releaseDir = join(ROOT, "src-tauri", "target", ...(target ? [target] : []), "release");
const exe = [`${productName}.exe`, "crab.exe"]
  .map((file) => join(releaseDir, file))
  .find((path) => existsSync(path));

if (!exe) {
  fail(
    `no executable in ${releaseDir}.\n` +
      (skipBuild ? "Nothing has been built there yet - drop --skip-build." : "The build produced no .exe."),
  );
}

if (!existsSync(NOTICES)) fail(`${NOTICES} is missing - run \`npm run notices\`.`);

rmSync(stage, { recursive: true, force: true });
rmSync(zip, { force: true });
mkdirSync(stage, { recursive: true });

copyFileSync(exe, join(stage, `${productName}.exe`));
copyFileSync(NOTICES, join(stage, "THIRD-PARTY-NOTICES.md"));
writeFileSync(join(stage, "README.txt"), readme(), "utf8");

compress(stage, zip);

console.log(`\n${zip}`);

/** Zip the staged folder, keeping the folder itself as the top-level entry. */
function compress(source, destination) {
  const command =
    process.platform === "win32"
      ? ["powershell", ["-NoProfile", "-Command", `Compress-Archive -Path '${source}' -DestinationPath '${destination}'`]]
      : ["zip", ["-qr", destination, name]];

  const result = spawnSync(command[0], command[1], {
    cwd: process.platform === "win32" ? ROOT : outRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.status !== 0) fail("could not create the zip");
}

function readme() {
  return [
    `${productName} ${version} - portable`,
    "",
    `Nothing to install. Unzip the folder anywhere and run ${productName}.exe.`,
    "Keep THIRD-PARTY-NOTICES.md beside it; the licence text in About is read",
    "from that file.",
    "",
    "Requirements",
    "  Windows 10 or later, 64-bit, with the Microsoft Edge WebView2 Runtime.",
    "  Windows 11 has it already, and so does any Windows 10 that has kept up",
    "  with updates. If the window comes up empty, install it from",
    "  https://developer.microsoft.com/microsoft-edge/webview2/",
    "",
    "First run",
    "  The build is not code-signed, so SmartScreen will warn once:",
    "  More info -> Run anyway.",
    "",
    "Your captures",
    `  Captures and settings live in %APPDATA%\\${productName}, not in this`,
    "  folder, so they survive replacing it with a newer version - and moving",
    "  the folder to another machine leaves them behind.",
    "",
  ].join("\n");
}

function fail(message) {
  console.error(`build-portable: ${message}`);
  process.exit(1);
}
