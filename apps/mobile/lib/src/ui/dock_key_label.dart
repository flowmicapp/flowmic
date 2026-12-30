import 'package:flutter/material.dart';

/// The word under the glyph of a computer key: one line, or two when it does
/// not fit, and the turn falls between words. A single word wider than the key
/// would be broken inside (「Очистит / ь」 on a 320 dp phone); then, and only
/// then, the letters get smaller until it stands on one line.
///
/// Han and kana may turn between any two characters, which is how they are
/// written; there the letters only get smaller where two lines are not enough.
class DockKeyLabel extends StatelessWidget {
  const DockKeyLabel(
    this.label, {
    super.key,
    this.labelKey,
    required this.style,
  });

  final String label;
  final Key? labelKey;
  final TextStyle style;

  static final RegExp _turnsAnywhere = RegExp('[\u3040-\u30ff\u3400-\u9fff]');

  T _measure<T>(
    BuildContext context,
    String text,
    double fontSize,
    T Function(TextPainter p) read, {
    int maxLines = 1,
    double maxWidth = double.infinity,
  }) {
    final TextPainter p = TextPainter(
      text: TextSpan(
        text: text,
        style: DefaultTextStyle.of(
          context,
        ).style.merge(style.copyWith(fontSize: fontSize)),
      ),
      textDirection: Directionality.of(context),
      textScaler: MediaQuery.textScalerOf(context),
      maxLines: maxLines,
    )..layout(maxWidth: maxWidth);
    final T value = read(p);
    p.dispose();
    return value;
  }

  double _width(BuildContext context, String text, double fontSize) =>
      _measure(context, text, fontSize, (TextPainter p) => p.width);

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (BuildContext context, BoxConstraints box) {
      double size = style.fontSize!;
      String shown = label;
      if (_turnsAnywhere.hasMatch(label)) {
        while (size > 5 &&
            _measure(
              context,
              label,
              size,
              (TextPainter p) => p.didExceedMaxLines,
              maxLines: 2,
              maxWidth: box.maxWidth,
            )) {
          size -= 0.5;
        }
      } else if (_width(context, label, size) > box.maxWidth) {
        // Hangul may be turned between any two syllables by the engine, so the
        // turn is written out instead of left to it.
        shown = label.replaceFirst(' ', '\n');
        for (final String word in shown.split('\n')) {
          // More than one pass: letter spacing and the text scaler do not
          // shrink in proportion to the font size.
          for (int pass = 0; pass < 6; pass++) {
            final double width = _width(context, word, size);
            if (width <= box.maxWidth) break;
            size *= (box.maxWidth - 0.5) / width;
          }
        }
      }
      return Text(
        shown,
        key: labelKey,
        maxLines: 2,
        overflow: TextOverflow.ellipsis,
        textAlign: TextAlign.center,
        style: style.copyWith(fontSize: size),
      );
    },
  );
}
