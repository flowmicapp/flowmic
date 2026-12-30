// verify/lint/changelog-release-sections-baseline.mjs
// Baseline DATA for verify/lint/changelog-release-sections.mjs — nothing else
// imports this, and run-all.mjs never runs it (lints are registered there by
// explicit import, not by a directory glob). Same shape as
// verify/lint/coordinate-anchors-baseline.mjs.
//
// 🔴🔴 THIS IS NOT A DEBT REGISTER. The other two baselines in this directory
// list things that are WRONG and may not get worse. This one lists things that
// are RIGHT and may not change: one entry per released version, fingerprinting
// the CHANGELOG.md section that version actually shipped with. An entry is a
// statement that this text is history.
//
// ENTRY FORMAT — `<version>|<sha256-12 of the section>|<line count>`:
//   · the section is its `## ` heading line through the line before the next
//     `## `, trailing whitespace stripped per line, trailing blank lines
//     dropped. The heading line is inside the digest, so re-spelling
//     `## 0.3.9` as `## 0.3.9（含 …）` is an edit like any other.
//   · the line count is redundant with the digest ON PURPOSE and is CHECKED,
//     so it cannot rot into decoration. It exists to make the failure legible:
//     "pinned 22 lines, now 24" says entries were folded in; the same count on
//     both sides says words were changed in place.
//   · malformed or duplicated entries FAIL rather than being skipped. A pin
//     that quietly does not parse is a slot, and a slot absorbs the edit it
//     was supposed to catch.
//
// SEEDED 2026-08-19 from the tree as it stood — 42 released versions, every one
// with a section, sha256 of CHANGELOG.md d227af5637eb…. ⚠️ The seed certifies
// only that this is what the file said that day; it cannot certify that what
// the file said was already correct. One thing IS known to be wrong inside a
// pinned section and is pinned anyway: the HTML comment above the restored
// `## 0.3.7` heading blames `bump-version.mjs` for renaming headings, and that
// script has never touched CHANGELOG.md (`grep -i changelog
// scripts/bump-version.mjs` = 0 hits). Fixing it is a deliberate edit followed
// by a deliberate re-pin — which is exactly the ceremony this file exists to
// impose, so the wrong sentence is left pinned rather than quietly corrected
// while seeding.
//
// REGENERATE with `CHANGELOG_PIN_DUMP=1 pnpm verify:lint` (paste-ready lines to
// stderr) and paste them over the array below. Hand-editing an entry is how a
// baseline silently stops describing reality. There is no --fix flag: re-pinning
// has to appear in a diff that someone reads, because the whole failure this
// gate exists for looked like housekeeping at the time.
//
// A VERSION WITH NO ENTRY IS A FAILURE, NOT A GAP. Every `chore(release)` commit
// puts its version in scope the moment it lands; the run right after a release
// is red until the pin is added. That is the intended cost, and it is stated in
// the lint's header under "RELEASED vs IN PROGRESS".

export const SHIPPED_SECTIONS = [
  '0.1.5|274c3256fb14|16',
  '0.1.7|e5b738b7ba57|15',
  '0.1.8|e0602c665337|17',
  '0.1.9|fbcb619c68ef|16',
  '0.1.10|725020c0c4ab|16',
  '0.1.11|7011d09663fa|12',
  '0.2.0|0a65366d4d27|40',
  '0.2.1|ab0eeca4d638|47',
  '0.2.2|1264d2390b07|20',
  '0.2.4|adb2606d63a5|32',
  '0.2.5|9c29df9b8509|23',
  '0.2.6|100574c8542d|31',
  '0.2.7|b9f82a10c02d|16',
  '0.2.8|842e740b8796|21',
  '0.2.9|2c99f6b36654|17',
  '0.2.10|b7b13d07bc83|16',
  '0.2.11|3fd6cee73a13|26',
  '0.2.47|24657a12aa5b|55',
  '0.2.48|4dfe5c5bfb7b|63',
  '0.2.49|a0217a29e777|58',
  '0.2.50|04576a80442f|26',
  '0.2.54|ef23a5aafec9|37',
  '0.2.55|d67f5dfbac0c|27',
  '0.2.56|8e92b12f59fa|55',
  '0.2.57|38cfb4807d95|36',
  '0.2.58|b22dc4188810|29',
  '0.2.59|1e03770507d5|17',
  '0.2.60|1e6c3c615304|149',
  '0.2.62|4e982bb11728|40',
  '0.2.63|758070d1cb24|43',
  '0.2.64|ca1ee49221f9|28',
  '0.2.65|d9c669c517db|29',
  '0.3.0|75a50af86cc6|28',
  '0.3.1|5f13bb3eca47|52',
  '0.3.2|9a2c7f17b208|29',
  '0.3.3|65bc3d91dc8c|30',
  '0.3.4|e63f416792b5|33',
  '0.3.5|cf501994f8cb|32',
  '0.3.6|6115410835c8|65',
  '0.3.7|979ea471a917|44',
  '0.3.8|918e8f768b71|93',
  '0.3.9|0a6d6f8fb40d|26',
  '0.3.10|1fc0eb0a5f03|50',
  '0.3.11|d405a3f20f9d|33',
  '0.3.12|646a0a6a5764|24',
  '0.3.13|ea37118550ad|9',
  '0.3.14|e90b3e7ed171|10',
  '0.3.15|ef9efb467887|5',
  '0.3.16|a9eaf0dc49d9|11',
  '0.3.17|7cd5dfaca828|7',
  '0.3.18|bc08b2708cd0|10',
  '0.3.19|a22c911237cb|10',
  '0.3.20|d6bb45b031d2|46',
  '0.3.21|759a83df631e|21',
  '0.3.22|3ce34deba73f|17',
  '0.3.23|689b1ec2d21a|23',
  '0.3.26|878ea2eee896|51',
  '0.3.27|80eb303d4370|73',
  '0.3.28|caa880f2dc2f|76',
  '0.3.29|3b0f33997661|73',
  '0.3.30|ad326f97b185|77',
  '0.3.31|b00f08c4ff9c|84',
  '0.3.32|7cec1db7236c|58',
  '0.3.33|8cd18788a873|60',
  '0.3.35|21b0307984bb|39',
  '0.3.36|40810e190b68|54',
  '0.3.37|964b4fd5c1ef|50',
  '0.3.38|857612b5f23e|55',
  '0.3.39|af79048d3bcd|14',
  '0.3.40|51eec00b1787|12',
  '0.3.41|0cfa9333434d|12',
  '0.3.42|abeabbaf0c88|43',
  '0.3.43|cc8fbea8b123|45',
  '0.3.44|78a6a687b965|62',
  '0.3.45|2afb29433286|59',
  '0.3.46|c64847ee42a5|117',
  '0.3.47|6b878e7a141e|54',
  '0.3.48|2ec37b9e2c57|46',
  '0.3.49|ff4255b43d54|48',
  '0.3.50|416993a4b128|53',
  '0.3.51|09f20ad0aa58|44',
  '0.3.52|e0829bd330a0|41',
  '0.3.53|aec5cbab8acc|38',
  '0.3.54|c370123b6d92|29',
  '0.3.55|794347bc933c|37',
  '0.3.56|2fae033287a0|42',
  '0.3.57|7d8282aadd51|104',
  '0.3.58|903ede074353|24',
  '0.3.59|7e228a1ccc95|37',
  '0.3.60|5cc790e51e9c|8',
  '0.3.61|2405546f111e|13',
  '0.3.62|158e0dc7dfb3|20',
  '0.3.63|6c19c9428a31|13',
  '0.3.64|a72d67d10652|25',
  '0.3.65|bcbf037181ec|30',
  '0.3.66|3f6f2a8aeb7b|40',
  '0.3.67|f1dcf8351a1f|31',
  '0.3.68|15cdcd390744|24',
  '0.3.69|f90ddb3ddb08|19',
  '0.3.70|d0848ee31e6d|28',
  '0.3.71|03c932469867|26',
  '0.3.72|37551dbd4fa2|25',
  '0.3.73|225467ac5f3f|17',
  '0.3.74|aec285a39dc4|52',
  '0.3.75|ad23da015b7e|34',
  '0.3.76|4c1ccdba8016|42',
  '0.3.77|c0c325c9397d|60',
  '0.3.78|6cdc62566bc9|35',
  '0.3.79|86ba351cdd2b|61',
  '0.3.80|bcb3aba09b14|45',
  '0.3.81|585ddf1623e3|32',
  '0.3.82|3bcb7812a558|19',
  '0.3.83|768c2974f615|18',
  '0.3.84|d5b805871e42|36',
  '0.3.85|3de77b701968|20',
  '0.3.86|3f57b933df92|16',
  '0.3.87|140ce6f27d23|11',
  '0.3.88|ef9f791b4843|9',
  '0.3.89|f62612e165e5|12',
  '0.3.90|c6e9ab679a34|7',
  '0.3.91|3b666b124728|9',
  '0.3.92|c365cebec632|32',
  '0.3.93|d3b1f6e57f2d|38',
  '0.3.94|fd9c9dec189a|46',
  '0.3.95|dac8910dff10|71',
  '0.3.96|65c5f1068f7a|33',
  '0.3.97|b599a634737b|28',
  '0.3.98|23b1f6ecf4ad|30',
  '0.3.99|1faf261a2f51|30',
  '0.3.100|aac08df68fa8|42',
  '0.3.101|cd400932040f|39',
  '0.3.102|02d5a5965350|28',
  '0.3.106|ef813754a755|21',
  '0.3.107|10ab9c71aff8|16',
  '0.3.108|e6dc8e77e8af|11',
  '0.3.109|7523e36107ec|12',
  '0.3.110|ca2fd2a0c37a|13',
  '0.3.111|27d23d5fbcd6|14',
  '0.3.112|b84024ef42da|13',
  '0.3.113|d0bf67a58520|13',
  '0.3.114|33523ad192a6|10',
  '0.3.115|c564b516f491|48',
  '0.3.116|f729567da53e|31',
  '0.3.117|079c5be635dd|33',
  '0.3.118|2eb89d3bb908|26',
  '0.3.119|60ebd28404b4|19',
  '0.3.120|d6377cd3c219|22',
  '0.3.121|09f91ec4038b|26',
  '0.3.122|8f46532809d2|28',
  '0.3.123|aa5ba6294c35|7',
  '0.3.124|010b39c2c3e4|6',
  '0.3.125|1b683fbbe7a4|6',
  '0.3.126|dfded0477480|5',
  '0.3.127|e938d95b2727|5',
  '0.3.128|a2d75d422187|5',
  '0.3.129|f187a1715727|5',
  '0.3.130|e4ea32c2b686|5',
  // 0.3.131 and 0.3.132 (website-only rounds, sha256-12 e733fd0e76d6 and 01394dfce1db, 5 lines each) are NOT pinned
  // here on purpose: their chore(release) commits exist only on origin/lane/learn-speech-opt, not in this history,
  // and a pin for a version this history never released fails the gate. Pin them when those commits arrive.
  '0.3.134|54b4d9c59ea5|11',
  '0.3.135|7a03f0e6e79f|9',
  '0.3.136|33b558461450|12',
  '0.3.137|b10cdf9155c2|28',
  '0.3.138|b74bf064d774|24',
  '0.3.139|a31f5b7d087e|8',
  '0.3.140|c7a8a1b77d25|7',
  '0.5.1|65cf6b8d3b36|8',
  '0.5.2|02dbec744432|9',
  '0.5.3|1f40abc97490|10',
  '0.5.4|4b1359aa1b31|12',
  '0.5.5|c79ef154e59c|22',
  '0.5.6|637fc4167ed5|25',
  '0.5.7|c827d7caede8|5',
  '0.5.8|79003004d07f|15',
  '0.5.9|ec4094556d29|19',
  '0.5.10|935562a3906c|20',
  '0.5.11|fa55cd14dfc0|22',
  '0.5.12|d6bfad80fae1|17',
  '0.5.13|f643d127c14a|18',
  '0.5.14|5e6067ca829d|14',
  '0.5.15|8f57c3f3466b|16',
  '0.5.16|3e9c8d7061db|18',
  '0.5.17|40fd0bf034c3|50',
];
