/**
 * Produce the portable Windows build: one `Crab-<version>-x64.exe` that runs
 * from wherever it is put, with nothing to install and nothing beside it.
 *
 * There is no Tauri bundle target for this, and none is needed. `tauri build
 * --no-bundle` already leaves a finished executable in `target/release`: the
 * frontend is compiled into it, and so is THIRD-PARTY-NOTICES.md - which is the
 * reason `include_str!` in commands.rs replaced the bundled resource. A licence
 * text in a file next to the exe is one a single-file download arrives without.
 * All this script does is find that executable, name it after the version so two
 * downloads cannot be confused, and put it somewhere predictable.
 *
 *   node scripts/build-portable.mjs
 *   node scripts/build-portable.mjs --target x86_64-pc-windows-msvc
 *   node scripts/build-portable.mjs --skip-build --target x86_64-pc-windows-msvc
 *
 * `--skip-build` takes whatever `tauri build` already produced, which is what CI
 * wants: the release job has just built this same executable to make the .msi,
 * and building it again would cost minutes for a byte-identical file.
 *
 * The build step only runs on Windows. This project cannot be cross-compiled
 * from macOS - `xcap` and WebView2 both need the MSVC toolchain - so anywhere
 * else the script says so and stops, rather than producing something that looks
 * like a Windows build and is not. Renaming a file works anywhere, so
 * `--skip-build` still runs off-Windows.
 */

import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CONFIG = join(ROOT, "src-tauri", "tauri.conf.json");

const args = process.argv.slice(2);
const skipBuild = args.includes("--skip-build");
const targetIndex = args.indexOf("--target");
const target = targetIndex === -1 ? null : args[targetIndex + 1];

if (targetIndex !== -1 && !target) fail("--target needs a triple, e.g. x86_64-pc-windows-msvc");

const config = JSON.parse(readFileSync(CONFIG, "utf8"));
const { productName, version } = config;

// The arch in the name comes from the target triple when one was given, so a
// build called x64 really is x64. Without a triple it is whatever the host is,
// and the Windows machines this ships to are all x86_64.
const arch = target ? target.split("-")[0].replace("x86_64", "x64") : "x64";

const outDir = join(ROOT, "src-tauri", "target", "portable");
const out = join(outDir, `${productName}-${version}-${arch}.exe`);

if (!skipBuild) {
  if (process.platform !== "win32") {
    fail(
      "a Windows build has to run on Windows - this project cannot be cross-compiled.\n" +
        "Run it there, or from the Actions tab: the Build installers workflow uploads\n" +
        "the portable .exe alongside the .msi. To take one from an executable that\n" +
        "already exists, pass --skip-build.",
    );
  }

  const build = ["tauri", "build", "--no-bundle", ...(target ? ["--target", target] : [])];
  console.log(`> npx ${build.join(" ")}`);
  const result = spawnSync("npx", build, { cwd: ROOT, stdio: "inherit", shell: true });
  if (result.status !== 0) fail("tauri build failed");
}

// Cargo names the executable after the crate; the bundlers are what rename it to
// the product name. Both spellings are looked for, so this keeps working if
// `mainBinaryName` is ever set.
const releaseDir = join(ROOT, "src-tauri", "target", ...(target ? [target] : []), "release");
const exe = [`${productName}.exe`, "crab.exe"]
  .map((file) => join(releaseDir, file))
  .find((path) => existsSync(path));

if (!exe) {
  fail(
    `no executable in ${releaseDir}.\n` +
      (skipBuild
        ? "Nothing has been built there yet - drop --skip-build."
        : "The build produced no .exe."),
  );
}

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
copyFileSync(exe, out);

console.log(`\n${out}`);

function fail(message) {
  console.error(`build-portable: ${message}`);
  process.exit(1);
}
