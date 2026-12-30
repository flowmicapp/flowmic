/// How long a notice at the bottom of the screen has to stay so that [text]
/// can be read. Material's own four seconds are enough for a few words; the
/// reason a pairing was refused is two or three sentences (NR-425).
///
/// Two seconds to notice it, then about twelve letters or five Han, Kana or
/// Hangul characters a second. Never shorter than Material's four seconds, and
/// never longer than twenty; the notice has a close button as well.
Duration noticeDuration(String text) {
  double seconds = 2;
  for (final int rune in text.runes) {
    seconds += rune >= 0x1100 ? 1 / 5 : 1 / 12;
  }
  return Duration(milliseconds: (seconds.clamp(4, 20) * 1000).round());
}
