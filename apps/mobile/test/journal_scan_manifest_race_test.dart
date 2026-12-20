// NR-167 — a manifest deleted between `exists` and the read is not a broken
// file, and a read that fails once on a file that is there is tried again
// before the scan quarantines it.
//
// SPEC-REF: lib/src/audio/retained_audio_journal_scan.dart
//   (`_readManifestRetrying`, `_ManifestGone`)

import 'dart:typed_data';

import 'package:flowmic/src/audio/retained_audio_journal.dart';
import 'package:flutter_test/flutter_test.dart';

import 'support/memory_journal_fs.dart';

const String _dir = '/nr167-scan';
const String _id = 'run-1757000000000000-r1757000000000';

/// Deletes the manifest (and, with [pcmToo], the PCM) right after the scan's
/// `exists` check answers true, or fails the first [failReads] reads.
class _RacingFs extends MemoryJournalFs {
  bool armed = false;
  bool pcmToo = false;
  int failReads = 0;
  int reads = 0;
  int deletedMidScan = 0;

  @override
  Future<bool> exists(String path) async {
    final bool there = await super.exists(path);
    if (armed && there && path.endsWith(RetainedAudioJournal.manifestSuffix)) {
      armed = false;
      deletedMidScan++;
      await deleteFile(path);
      if (pcmToo) {
        await deleteFile(path.replaceFirst(
            RetainedAudioJournal.manifestSuffix, RetainedAudioJournal.pcmSuffix));
      }
    }
    return there;
  }

  @override
  Future<Uint8List> readBytes(String path) async {
    if (path.endsWith(RetainedAudioJournal.manifestSuffix)) {
      reads++;
      if (failReads > 0) {
        failReads--;
        throw StateError('transient read failure');
      }
    }
    return super.readBytes(path);
  }
}

Future<_RacingFs> _seeded() async {
  final _RacingFs fs = _RacingFs();
  final RetainedAudioJournal j = await RetainedAudioJournal.open(
      dirPath: _dir, recordingId: _id, fs: fs, commitInterval: const Duration(days: 1));
  await j.appendPcm(Uint8List(3200));
  await j.close();
  return fs;
}

void main() {
  test('deleted between exists and read, with its audio ⇒ not quarantined', () async {
    final _RacingFs fs = await _seeded();
    fs
      ..armed = true
      ..pcmToo = true;
    final List<JournalNotice> notices = <JournalNotice>[];
    final List<RecordingScan> scans = await RetainedAudioJournalScan.scan(
        dirPath: _dir, fs: fs, onNotice: notices.add);
    expect(fs.deletedMidScan, 1, reason: 'control: the manifest went mid-scan');
    expect(notices.where((JournalNotice n) => n.code == JournalNotice.codeQuarantined),
        isEmpty);
    expect(scans.where((RecordingScan s) => s.quarantined), isEmpty);
    expect(scans.every((RecordingScan s) => s.observedLength == 0), isTrue);
  });

  test('a read that fails twice on a file that is there succeeds the third time',
      () async {
    final _RacingFs fs = await _seeded()
      ..failReads = 2;
    final List<RecordingScan> scans =
        await RetainedAudioJournalScan.scan(dirPath: _dir, fs: fs);
    expect(fs.reads, 3, reason: 'control: two reads failed');
    expect(scans.single.quarantined, isFalse);
    expect(scans.single.manifest, isNotNull);
  });

  test('a read that keeps failing on a file that is there is still quarantined',
      () async {
    final _RacingFs fs = await _seeded()
      ..failReads = 99;
    final List<RecordingScan> scans =
        await RetainedAudioJournalScan.scan(dirPath: _dir, fs: fs);
    expect(fs.reads, 3);
    expect(scans.single.quarantined, isTrue);
  });
}
