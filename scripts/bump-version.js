#!/usr/bin/env node
/**
 * scripts/bump-version.js
 *
 * Usage:
 *   node scripts/bump-version.js 1.0.12              # Set app version
 *   node scripts/bump-version.js --refactor 1.0.0    # Set refactor version
 *   node scripts/bump-version.js --check             # Check consistency only
 *   node scripts/bump-version.js --prebuild          # Run pre-build checks
 *
 * Syncs app version across:
 *   - packages/app/package.json
 *   - packages/app/src-tauri/tauri.conf.json
 *   - packages/app/src-tauri/Cargo.toml
 *   - packages/app-expo/package.json
 *   - packages/app-expo/app.config.js (expo.version)
 * Refactor version lives independently in:
 *   - packages/core/src/version.ts (REFACTOR_VERSION)
 */
const fs = require("fs");
const path = require("path");
const { execSync } = require("child_process");

const ROOT = path.resolve(__dirname, "..");

const VERSION_FILES = [
  {
    path: "packages/app/package.json",
    read: (content) => JSON.parse(content).version,
    write: (content, version) => {
      const json = JSON.parse(content);
      json.version = version;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    path: "packages/app/src-tauri/tauri.conf.json",
    read: (content) => JSON.parse(content).version,
    write: (content, version) => {
      const json = JSON.parse(content);
      json.version = version;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    path: "packages/app/src-tauri/Cargo.toml",
    read: (content) => {
      const match = content.match(/^version = "([^"]+)"$/m);
      if (!match) {
        throw new Error("Could not find package version in Cargo.toml");
      }
      return match[1];
    },
    write: (content, version) => {
      if (!/^version = "([^"]+)"$/m.test(content)) {
        throw new Error("Could not find package version in Cargo.toml");
      }
      return content.replace(/^version = "[^"]+"$/m, `version = "${version}"`);
    },
  },
  {
    path: "packages/app-expo/package.json",
    read: (content) => JSON.parse(content).version,
    write: (content, version) => {
      const json = JSON.parse(content);
      json.version = version;
      return JSON.stringify(json, null, 2) + "\n";
    },
  },
  {
    path: "packages/app-expo/app.config.js",
    read: (content) => {
      const match = content.match(/^\s*version:\s*"([^"]+)"\s*,\s*$/m);
      if (!match) {
        throw new Error("Could not find expo.version in app.config.js");
      }
      return match[1];
    },
    write: (content, version) => {
      if (!/^\s*version:\s*"([^"]+)"\s*,\s*$/m.test(content)) {
        throw new Error("Could not find expo.version in app.config.js");
      }
      return content.replace(
        /^(\s*version:\s*)"[^"]+"(\s*,\s*)$/m,
        `$1"${version}"$2`
      );
    },
  },
];

const REFACTOR_VERSION_FILE = {
  path: "packages/core/src/version.ts",
  read: (content) => {
    const match = content.match(/^export const REFACTOR_VERSION = "([^"]+)";$/m);
    if (!match) {
      throw new Error("Could not find REFACTOR_VERSION in packages/core/src/version.ts");
    }
    return match[1];
  },
  write: (content, version) => {
    if (!/^export const REFACTOR_VERSION = "[^"]+";$/m.test(content)) {
      throw new Error("Could not find REFACTOR_VERSION in packages/core/src/version.ts");
    }
    return content.replace(
      /^export const REFACTOR_VERSION = "[^"]+";$/m,
      `export const REFACTOR_VERSION = "${version}";`
    );
  },
};

function readVersions() {
  return VERSION_FILES.map((f) => {
    const fullPath = path.join(ROOT, f.path);
    const content = fs.readFileSync(fullPath, "utf8");
    return { file: f.path, version: f.read(content) };
  });
}

function checkConsistency() {
  const versions = readVersions();
  const unique = [...new Set(versions.map((v) => v.version))];
  const refactorPath = path.join(ROOT, REFACTOR_VERSION_FILE.path);
  const refactorVersion = REFACTOR_VERSION_FILE.read(fs.readFileSync(refactorPath, "utf8"));

  console.log("Version check:");
  for (const v of versions) {
    console.log(`  ${v.file}: ${v.version}`);
  }
  console.log(`  ${REFACTOR_VERSION_FILE.path}: ${refactorVersion} (refactor)`);

  if (unique.length !== 1) {
    console.error("\nERROR: Version mismatch detected!");
    process.exit(1);
  }
  if (!/^\d+\.\d+\.\d+$/.test(refactorVersion)) {
    console.error(`\nERROR: Invalid refactor version: ${refactorVersion} (expected x.y.z)`);
    process.exit(1);
  }

  console.log(`\nAll versions consistent: ${unique[0]} (refactor ${refactorVersion})`);
  return unique[0];
}

function setVersion(newVersion) {
  if (!/^\d+\.\d+\.\d+$/.test(newVersion)) {
    console.error(`Invalid version format: ${newVersion} (expected x.y.z)`);
    process.exit(1);
  }

  for (const f of VERSION_FILES) {
    const fullPath = path.join(ROOT, f.path);
    const content = fs.readFileSync(fullPath, "utf8");
    const updated = f.write(content, newVersion);
    fs.writeFileSync(fullPath, updated, "utf8");
    console.log(`  Updated ${f.path} -> ${newVersion}`);
  }

  console.log(`\nVersion bumped to ${newVersion}`);
}

function setRefactorVersion(newVersion) {
  if (!/^\d+\.\d+\.\d+$/.test(newVersion)) {
    console.error(`Invalid refactor version format: ${newVersion} (expected x.y.z)`);
    process.exit(1);
  }
  const fullPath = path.join(ROOT, REFACTOR_VERSION_FILE.path);
  const content = fs.readFileSync(fullPath, "utf8");
  const updated = REFACTOR_VERSION_FILE.write(content, newVersion);
  fs.writeFileSync(fullPath, updated, "utf8");
  console.log(`  Updated ${REFACTOR_VERSION_FILE.path} -> ${newVersion} (refactor)`);
}

function runPrebuildChecks() {
  console.log("\n🔍 Running pre-build checks...\n");

  console.log("1️⃣  Checking TypeScript compilation for packages/app...");
  try {
    execSync("pnpm exec tsc --noEmit", {
      cwd: path.join(ROOT, "packages/app"),
      stdio: "inherit",
    });
    console.log("   ✅ packages/app: TypeScript OK\n");
  } catch {
    console.error("   ❌ packages/app: TypeScript errors found!");
    process.exit(1);
  }

  console.log("2️⃣  Checking TypeScript compilation for packages/app-expo...");
  try {
    execSync("pnpm exec tsc --noEmit", {
      cwd: path.join(ROOT, "packages/app-expo"),
      stdio: "inherit",
    });
    console.log("   ✅ packages/app-expo: TypeScript OK\n");
  } catch {
    console.error("   ❌ packages/app-expo: TypeScript errors found!");
    process.exit(1);
  }

  console.log("3️⃣  Checking TypeScript compilation for packages/core...");
  try {
    execSync("pnpm exec tsc --noEmit", {
      cwd: path.join(ROOT, "packages/core"),
      stdio: "inherit",
    });
    console.log("   ✅ packages/core: TypeScript OK\n");
  } catch {
    console.error("   ❌ packages/core: TypeScript errors found!");
    process.exit(1);
  }

  console.log("4️⃣  Checking dependencies...");
  const pkgApp = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages/app/package.json"), "utf8")
  );
  const pkgAppExpo = JSON.parse(
    fs.readFileSync(path.join(ROOT, "packages/app-expo/package.json"), "utf8")
  );

  const depsToCheck = ["pdfjs-dist", "onnxruntime-node", "onnxruntime-web"];
  const missingDeps = [];

  for (const dep of depsToCheck) {
    if (pkgApp.dependencies?.[dep]) {
      const nodeModulesPath = path.join(ROOT, "node_modules", dep);
      if (!fs.existsSync(nodeModulesPath)) {
        missingDeps.push(`packages/app needs '${dep}' but not installed`);
      }
    }
    if (pkgAppExpo.dependencies?.[dep]) {
      const nodeModulesPath = path.join(ROOT, "node_modules", dep);
      if (!fs.existsSync(nodeModulesPath)) {
        missingDeps.push(`packages/app-expo needs '${dep}' but not installed`);
      }
    }
  }

  if (missingDeps.length > 0) {
    console.error("   ❌ Missing dependencies:");
    missingDeps.forEach((m) => console.error(`      - ${m}`));
    console.error("\n   Run 'pnpm install' in the root directory.");
    process.exit(1);
  }

  console.log("   ✅ All dependencies installed\n");

  console.log("✅ All pre-build checks passed!\n");
}

// Main
const arg = process.argv[2];

if (!arg) {
  console.log("Usage:");
  console.log("  node scripts/bump-version.js <version>              # Set app version");
  console.log("  node scripts/bump-version.js --refactor <version>   # Set refactor version");
  console.log("  node scripts/bump-version.js --check                # Check consistency");
  console.log("  node scripts/bump-version.js --prebuild             # Run pre-build checks");
  process.exit(0);
}

if (arg === "--check") {
  checkConsistency();
} else if (arg === "--refactor") {
  const nextRefactorVersion = process.argv[3];
  if (!nextRefactorVersion) {
    console.error("Missing refactor version. Usage: node scripts/bump-version.js --refactor <x.y.z>");
    process.exit(1);
  }
  setRefactorVersion(nextRefactorVersion);
  checkConsistency();
} else if (arg === "--prebuild") {
  runPrebuildChecks();
  checkConsistency();
} else {
  runPrebuildChecks();
  setVersion(arg);
  checkConsistency();
}
