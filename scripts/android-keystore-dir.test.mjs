#!/usr/bin/env node
// Drill for NR-236: apps/mobile/android/app/build.gradle.kts takes the release
// keystore directory from FLOWMIC_KEYSTORE_DIR, so a lane slot (which has no
// .local/keystore of its own, on purpose) can sign a release from the main
// checkout's keystore; unset, the tree's own .local/keystore is used as before.
// Static: Gradle cannot be imported, so the kts text is read (same approach as
// scripts/android-sdk-pin.test.mjs).
//
// REVERSE CONTROL: delete the System.getenv("FLOWMIC_KEYSTORE_DIR") read ->
// "the directory comes from FLOWMIC_KEYSTORE_DIR" goes red.
//
// Exit 0 = pass, 1 = fail (contract of scripts/run-script-tests.mjs).

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const kts = readFileSync(path.join(ROOT, 'apps', 'mobile', 'android', 'app', 'build.gradle.kts'), 'utf8');

let failures = 0;
function check(ok, what) {
  if (ok) console.log(`  PASS ${what}`);
  else { failures += 1; console.log(`  FAIL ${what}`); }
}

check(/System\.getenv\("FLOWMIC_KEYSTORE_DIR"\)/.test(kts), 'the directory comes from FLOWMIC_KEYSTORE_DIR');
check(/\(keystoreDirOverride \?: repoRoot\.resolve\("\.local\/keystore"\)\)\.resolve\("key\.properties"\)/.test(kts),
  'key.properties is read from that directory, else from the tree\'s own .local/keystore (unchanged default)');
check(/keystoreDirOverride != null -> keystoreDirOverride\.resolve\(f\.name\)/.test(kts) && /else -> repoRoot\.resolve\(prop\)/.test(kts),
  'with the override, storeFile is the file of that name in that directory; without it, repo-root-relative as before');
check(/storeFile = keystoreStoreFile\(keystoreProperties\.getProperty\("storeFile"\)\)/.test(kts), 'the signing config uses that resolution');
check(!/storeFile = repoRoot\.resolve\(/.test(kts), 'no second, override-blind resolution is left behind');
check(/FLOWMIC_KEYSTORE_DIR to a directory holding key\.properties/.test(kts), 'a release build without a keystore names the variable in its error');

if (failures > 0) {
  console.log(`\nFAIL android-keystore-dir: ${failures} failed`);
  process.exit(1);
}
console.log('\nPASS android-keystore-dir');
process.exit(0);
