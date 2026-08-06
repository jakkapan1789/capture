/**
 * Regenerate THIRD-PARTY-NOTICES.md from what this app actually ships.
 *
 * Run by hand (`npm run notices`) whenever a dependency is added, removed or
 * bumped - not from the build. The Rust half needs a populated
 * `~/.cargo/registry`, which CI's frontend job has no reason to have, and a
 * notices file that silently comes out empty would be worse than one that is a
 * commit behind.
 *
 * Why the file exists at all: nearly every dependency here is MIT or Apache-2.0,
 * and both of those are conditional grants. MIT requires its copyright notice and
 * permission notice to be included "in all copies or substantial portions of the
 * Software"; Apache-2.0 section 4(a) requires a copy of the licence to be given
 * to every recipient, and 4(d) requires the contents of any NOTICE file to be
 * reproduced. A list of names and SPDX identifiers satisfies neither - the texts
 * themselves have to travel with the binary. They are collected here, compiled
 * into the executable by `include_str!` in commands.rs - beside it is not enough
 * for the portable build, which is one file people copy on its own - and shown
 * in the About window.
 *
 * Scope is deliberately "everything that could plausibly be linked in": the union
 * of the macOS and Windows dependency graphs, minus build-only and dev-only
 * dependencies. Attributing a crate that turned out to be compiled away costs a
 * paragraph; missing one that was not is a licence breach.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const TARGETS = ["aarch64-apple-darwin", "x86_64-apple-darwin", "x86_64-pc-windows-msvc"];
const MANIFEST = "src-tauri/Cargo.toml";
const LICENCE_FILE = /^(LICEN[CS]E|COPYING|NOTICE|UNLICENSE)([-._].*)?$/i;

/**
 * Components that are compiled into something we ship but are not a package in
 * either dependency graph, so no tool can find them.
 *
 * `zxing-wasm` is an MIT wrapper around a `.wasm` build of zxing-cpp, which is
 * Apache-2.0, which in turn embeds zint under BSD-3-Clause. We ship that `.wasm`,
 * so both obligations are ours; neither appears in package-lock.json.
 */
const EMBEDDED = [
  {
    name: "zxing-cpp",
    version: "(bundled in zxing-wasm 3.1.2)",
    licence: "Apache-2.0",
    url: "https://github.com/zxing-cpp/zxing-cpp",
    note: "Compiled to WebAssembly and shipped inside zxing-wasm; this app's barcode and QR reading is this library.",
  },
  {
    name: "zint",
    version: "(bundled in zxing-wasm 3.1.2)",
    licence: "BSD-3-Clause",
    url: "https://sourceforge.net/projects/zint/",
    note: "A submodule of zxing-cpp, present in the same WebAssembly binary.",
  },
];

/**
 * Canonical licence texts, for packages that declare a licence and vendor no
 * copy of it.
 *
 * Roughly one package in eight is like this - the whole `objc2-*` family, for
 * one - and skipping them would leave the notices claiming to be complete while
 * being short several dozen attributions. The texts are the standard ones; where
 * a licence carries a copyright line, `{{COPYRIGHT}}` stands in for it, because
 * the package did not state a holder anywhere a script can read. Naming the
 * package's own authors is the accurate thing to say there, and is what the
 * dual-licensed crates intend.
 *
 * The files were taken from crates in this app's own dependency tree that do
 * ship the text, so they are not transcriptions and cannot have drifted.
 */
const CANONICAL = new Map(
  readdirSync("scripts/licence-texts").map((entry) => [
    entry.replace(/\.txt$/, ""),
    readFileSync(join("scripts/licence-texts", entry), "utf8").trim(),
  ]),
);

/**
 * The licence to fall back to, out of a possibly compound SPDX expression.
 *
 * `OR` means the recipient picks, so the first identifier we hold a text for is
 * a valid choice. `AND` means every part applies, and both parts are emitted.
 */
function fallbackTexts(pkg) {
  const ids = pkg.licence.split(/\s+(?:OR|AND)\s+|\//).map((id) => id.trim().replace(/^\(|\)$/g, ""));
  const conjunctive = / AND /.test(pkg.licence);
  const chosen = conjunctive ? ids.filter((id) => CANONICAL.has(id)) : ids.filter((id) => CANONICAL.has(id)).slice(0, 1);

  return chosen.map((id) => ({
    file: id,
    standard: true,
    text: CANONICAL.get(id).replace("{{COPYRIGHT}}", `Copyright (c) the ${pkg.name} authors`),
  }));
}

/** Every licence-ish file sitting in a package directory, longest first. */
function licenceTexts(dir) {
  if (!dir || !existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((entry) => LICENCE_FILE.test(entry))
    .sort()
    .flatMap((entry) => {
      try {
        const text = readFileSync(join(dir, entry), "utf8").trim();
        return text ? [{ file: entry, text }] : [];
      } catch {
        return [];
      }
    });
}

function cargoPackages() {
  // `cargo tree -e normal` drops build-dependencies and dev-dependencies, and
  // resolving per target drops the crates for platforms we do not ship. The
  // union across targets is what any of our builds can contain.
  const shipped = new Set();
  for (const target of TARGETS) {
    const out = execFileSync(
      "cargo",
      ["tree", "--manifest-path", MANIFEST, "-e", "normal", "--target", target, "--prefix", "none", "--format", "{p}"],
      { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
    );
    for (const line of out.split("\n")) {
      const match = line.trim().match(/^([A-Za-z0-9_.-]+) v([^ ]+)/);
      if (match) shipped.add(`${match[1]}@${match[2]}`);
    }
  }

  const metadata = JSON.parse(
    execFileSync("cargo", ["metadata", "--manifest-path", MANIFEST, "--format-version", "1"], {
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
    }),
  );

  const packages = [];
  for (const pkg of metadata.packages) {
    const key = `${pkg.name}@${pkg.version}`;
    if (!shipped.has(key)) continue;
    // This app's own crate is not a third party.
    if (pkg.name === "crab") continue;
    packages.push({
      name: pkg.name,
      version: pkg.version,
      licence: pkg.license ?? "see licence text",
      url: pkg.repository ?? pkg.homepage ?? `https://crates.io/crates/${pkg.name}`,
      texts: licenceTexts(dirname(pkg.manifest_path)),
    });
  }
  return packages;
}

function npmPackages() {
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  const packages = [];
  for (const [path, entry] of Object.entries(lock.packages)) {
    // "" is this app; `dev` and `devOptional` never reach the bundle.
    if (!path || entry.dev || entry.devOptional) continue;
    const dir = path.startsWith("node_modules/") ? path : null;
    const name = dir ? dir.replace(/^node_modules\//, "") : path;
    packages.push({
      name,
      version: entry.version ?? "",
      licence: entry.license ?? "see licence text",
      url: entry.resolved ? `https://www.npmjs.com/package/${name}` : "",
      texts: licenceTexts(dir),
    });
  }
  return packages;
}

/**
 * Group packages by the exact licence text they carry.
 *
 * Hundreds of MIT crates ship a byte-identical MIT text apart from the copyright
 * line, and a file that repeated each one would be unreadable - which defeats the
 * point of publishing it. Identical texts are printed once with every package
 * they cover listed above them; differing copyright lines make different texts,
 * so no attribution is lost to the deduplication.
 */
function groupByText(packages) {
  const groups = new Map();
  for (const pkg of packages) {
    for (const { text, standard } of pkg.texts) {
      const key = createHash("sha256").update(text).digest("hex");
      if (!groups.has(key)) groups.set(key, { text, packages: [] });
      // Say when a text is the standard one rather than the package's own copy.
      // Someone checking an attribution should be able to see which of the two
      // they are reading without going and looking at the package.
      groups.get(key).packages.push(`${pkg.name} ${pkg.version}${standard ? " *" : ""}`);
    }
  }
  return [...groups.values()].sort((a, b) => b.packages.length - a.packages.length);
}

function summaryTable(packages) {
  const lines = ["| Package | Version | Licence |", "| --- | --- | --- |"];
  for (const pkg of [...packages].sort((a, b) => a.name.localeCompare(b.name))) {
    const name = pkg.url ? `[${pkg.name}](${pkg.url})` : pkg.name;
    lines.push(`| ${name} | ${pkg.version} | ${pkg.licence} |`);
  }
  return lines.join("\n");
}

const rust = cargoPackages();
const npm = npmPackages();

// Fill the gaps before anything is written, so the summary counts and the texts
// below them describe the same set.
for (const pkg of [...rust, ...npm]) {
  if (pkg.texts.length === 0) pkg.texts = fallbackTexts(pkg);
}
// Checked before a byte is written. A package here vendors no licence text and
// declares a licence this script holds no canonical copy of, so it would appear
// in the summary table with nothing behind it - exactly the gap this file exists
// to close. Add its text to scripts/licence-texts/ and run again.
const missing = [...rust, ...npm].filter((pkg) => pkg.texts.length === 0);
if (missing.length > 0) {
  console.error(`notices: ${missing.length} package(s) have no licence text; nothing written:`);
  for (const pkg of missing) console.error(`  ${pkg.name} ${pkg.version} (${pkg.licence})`);
  process.exit(1);
}

const out = [];
out.push("# Third-party notices");
out.push("");
out.push("Crab is MIT licensed (see LICENSE). It is built on the work below, each of");
out.push("which keeps its own licence. This file is generated by");
out.push("`scripts/generate-notices.mjs` and ships inside the application, because MIT");
out.push("and Apache-2.0 both require their text to reach whoever receives the binary.");
out.push("");
out.push("Two obligations worth stating plainly rather than leaving to be inferred:");
out.push("");
out.push("- **Apache-2.0 section 4(d)** — where a dependency ships a `NOTICE` file, its");
out.push("  contents are reproduced below alongside that dependency's licence.");
out.push("- **MPL-2.0** — a few dependencies are under the Mozilla Public License 2.0.");
out.push("  They are used unmodified, and their source is available from the project");
out.push("  linked in the table below, under the MPL. Nothing in Crab's own source is");
out.push("  covered by the MPL.");
out.push("");
out.push("## Embedded components");
out.push("");
for (const item of EMBEDDED) {
  out.push(`- **${item.name}** ${item.version} — ${item.licence} — <${item.url}>  `);
  out.push(`  ${item.note}`);
}
out.push("");
out.push(`## Rust dependencies (${rust.length})`);
out.push("");
out.push(summaryTable(rust));
out.push("");
out.push(`## JavaScript dependencies (${npm.length})`);
out.push("");
out.push(summaryTable(npm));
out.push("");
out.push("## Licence texts");
out.push("");
out.push("Identical texts are printed once, listing every package they cover. A `*`");
out.push("marks a package that declares a licence but ships no copy of it; the standard");
out.push("text of the licence it chose is reproduced in its place, attributed to that");
out.push("package's own authors.");
out.push("");

for (const group of groupByText([...rust, ...npm])) {
  out.push("---");
  out.push("");
  out.push(`**Applies to:** ${group.packages.sort().join(", ")}`);
  out.push("");
  out.push("```");
  out.push(group.text);
  out.push("```");
  out.push("");
}

writeFileSync("THIRD-PARTY-NOTICES.md", `${out.join("\n")}\n`);

console.log(`notices: ${rust.length} Rust and ${npm.length} JavaScript packages`);
