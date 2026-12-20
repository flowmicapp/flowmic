import 'dart:typed_data';

import 'package:flutter/services.dart' show PlatformException;
import 'package:flutter_test/flutter_test.dart';
import 'package:image_picker/image_picker.dart';

import 'package:flowmic/src/session/image_payload.dart';
import 'package:flowmic/src/session/image_send_vocabulary.dart';
import 'package:flowmic/src/session/platform_image_picker.dart';

class _SpyXFile extends Fake implements XFile {
  _SpyXFile(this.id, this.bytes, this.readLog);

  final String id;
  final Uint8List bytes;
  final List<String> readLog;

  @override
  Future<Uint8List> readAsBytes() async {
    readLog.add(id);
    return bytes;
  }
}

class _RecordedMultiCall {
  _RecordedMultiCall({
    required this.maxWidth,
    required this.maxHeight,
    required this.imageQuality,
    required this.limit,
    required this.requestFullMetadata,
  });

  final double? maxWidth;
  final double? maxHeight;
  final int? imageQuality;
  final int? limit;
  final bool requestFullMetadata;
}

class _FakePluginImagePicker extends Fake implements ImagePicker {
  List<XFile> multiResult = <XFile>[];
  XFile? singleResult;
  Object? error;
  final List<_RecordedMultiCall> multiCalls = <_RecordedMultiCall>[];
  int singleCalls = 0;

  @override
  Future<XFile?> pickImage({
    required ImageSource source,
    double? maxWidth,
    double? maxHeight,
    int? imageQuality,
    CameraDevice preferredCameraDevice = CameraDevice.rear,
    bool requestFullMetadata = true,
  }) async {
    singleCalls++;
    if (error != null) throw error!;
    return singleResult;
  }

  @override
  Future<List<XFile>> pickMultiImage({
    double? maxWidth,
    double? maxHeight,
    int? imageQuality,
    int? limit,
    bool requestFullMetadata = true,
  }) async {
    multiCalls.add(
      _RecordedMultiCall(
        maxWidth: maxWidth,
        maxHeight: maxHeight,
        imageQuality: imageQuality,
        limit: limit,
        requestFullMetadata: requestFullMetadata,
      ),
    );
    if (error != null) throw error!;
    return multiResult;
  }
}

void main() {
  test('pickImages returns ordered lazy handles without reading bytes eagerly',
      () async {
    final List<String> readLog = <String>[];
    final _FakePluginImagePicker plugin = _FakePluginImagePicker()
      ..multiResult = <XFile>[
        _SpyXFile('first', Uint8List.fromList(<int>[1]), readLog),
        _SpyXFile('second', Uint8List.fromList(<int>[2, 2]), readLog),
        _SpyXFile('third', Uint8List.fromList(<int>[3, 3, 3]), readLog),
      ];
    final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

    final List<PickedImageRef> refs = await picker.pickImages(
      const ImagePickSpec.compressed(
        kImagePickMaxEdge,
        kImagePickQuality,
      ),
    );

    expect(plugin.multiCalls, hasLength(1));
    expect(plugin.multiCalls.single.limit, kImageMultiPickMax);
    expect(plugin.multiCalls.single.maxWidth, kImagePickMaxEdge);
    expect(plugin.multiCalls.single.maxHeight, kImagePickMaxEdge);
    expect(plugin.multiCalls.single.imageQuality, kImagePickQuality);
    expect(plugin.multiCalls.single.requestFullMetadata, isFalse);
    expect(refs, hasLength(3));
    expect(
      readLog,
      isEmpty,
      reason: 'picker must return lazy handles without loading images into RAM',
    );

    expect(await refs[0].readBytes(), Uint8List.fromList(<int>[1]));
    expect(readLog, <String>['first']);
    expect(await refs[1].readBytes(), Uint8List.fromList(<int>[2, 2]));
    expect(readLog, <String>['first', 'second']);
    expect(await refs[2].readBytes(), Uint8List.fromList(<int>[3, 3, 3]));
    expect(readLog, <String>['first', 'second', 'third']);
  });

  test(
      'pickImages refuses loudly with ImagePickTooMany when platform ignores '
      'limit (6 returned) and reads zero bytes', () async {
    final List<String> readLog = <String>[];
    final _FakePluginImagePicker plugin = _FakePluginImagePicker()
      ..multiResult = List<XFile>.generate(
        6,
        (int i) => _SpyXFile('img-$i', Uint8List.fromList(<int>[i]), readLog),
      );
    final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

    await expectLater(
      () => picker.pickImages(
        const ImagePickSpec.compressed(
          kCloudImagePickMaxEdge,
          kCloudImagePickQuality,
        ),
      ),
      throwsA(
        isA<ImagePickTooMany>()
            .having((ImagePickTooMany e) => e.pickedCount, 'pickedCount', 6)
            .having((ImagePickTooMany e) => e.limit, 'limit', 5),
      ),
    );
    expect(
      readLog,
      isEmpty,
      reason: 'extras must never be silently dropped or eagerly decoded',
    );
  });

  test('pickImages returns empty list when cancelled', () async {
    final _FakePluginImagePicker plugin = _FakePluginImagePicker()
      ..multiResult = const <XFile>[];
    final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

    final List<PickedImageRef> refs = await picker.pickImages(
      const ImagePickSpec.original(),
    );

    expect(refs, isEmpty);
    expect(plugin.multiCalls.single.maxWidth, isNull);
    expect(plugin.multiCalls.single.maxHeight, isNull);
    expect(plugin.multiCalls.single.imageQuality, isNull);
  });

  test('pickImages maps known photo permission denial codes to ImagePickDenied',
      () async {
    for (final String code in kPhotoDeniedCodes) {
      final _FakePluginImagePicker plugin = _FakePluginImagePicker()
        ..error = PlatformException(code: code, message: 'denied');
      final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

      await expectLater(
        () => picker.pickImages(
          const ImagePickSpec.compressed(
            kImagePickMaxEdge,
            kImagePickQuality,
          ),
        ),
        throwsA(isA<ImagePickDenied>()),
      );
    }
  });

  test('pickImages rethrows unrecognised PlatformException loudly', () async {
    final _FakePluginImagePicker plugin = _FakePluginImagePicker()
      ..error = PlatformException(code: 'picker_io_error', message: 'boom');
    final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

    await expectLater(
      () => picker.pickImages(
        const ImagePickSpec.compressed(
          kImagePickMaxEdge,
          kImagePickQuality,
        ),
      ),
      throwsA(
        isA<PlatformException>().having(
          (PlatformException e) => e.code,
          'code',
          'picker_io_error',
        ),
      ),
    );
  });

  test('single-picture pickImage path keeps existing contract', () async {
    final List<String> readLog = <String>[];
    final _FakePluginImagePicker plugin = _FakePluginImagePicker()
      ..singleResult = _SpyXFile('only', Uint8List.fromList(<int>[9]), readLog);
    final PlatformImagePicker picker = PlatformImagePicker(picker: plugin);

    final Uint8List? bytes = await picker.pickImage(
      const ImagePickSpec.compressed(
        kImagePickMaxEdge,
        kImagePickQuality,
      ),
    );
    expect(plugin.singleCalls, 1);
    expect(bytes, Uint8List.fromList(<int>[9]));
    expect(readLog, <String>['only']);

    plugin
      ..singleResult = null
      ..error = null;
    expect(
      await picker.pickImage(const ImagePickSpec.original()),
      isNull,
    );

    plugin.error = PlatformException(code: 'photo_access_denied');
    await expectLater(
      () => picker.pickImage(const ImagePickSpec.original()),
      throwsA(isA<ImagePickDenied>()),
    );
  });
}
