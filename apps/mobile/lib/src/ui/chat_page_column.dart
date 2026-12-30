// The conversation page's one column, top to bottom: header, notice, waiting
// recordings, message list, dock.
//
// It is a [Column] with the list in an [Expanded], in every pixel, as long as
// everything fits. What a [Column] cannot do is tell the notice how much room is
// left, so a tall notice pushed the dock, and the talk button with it, past the
// bottom of a low screen. Here the dock is laid out BEFORE the notice, and the
// notice is told the room that remains: the blank around its sentence gives way
// first ([GivingPadding]), never its words.
//
// A notice whose words do not fit even then still pushes the dock down, as it
// always did, and still raises the overflow error a [Column] raises. That is
// deliberate: what may be covered in that case is a visible decision (ledger
// NR-471), not something to be hidden here.

import 'dart:math' as math;

import 'package:flutter/foundation.dart' show precisionErrorTolerance;
import 'package:flutter/rendering.dart';
import 'package:flutter/widgets.dart';

enum ChatPageSlot { header, notice, recovery, list, dock }

class ChatPageColumn
    extends SlottedMultiChildRenderObjectWidget<ChatPageSlot, RenderBox> {
  const ChatPageColumn({
    super.key,
    required this.header,
    required this.notice,
    required this.recovery,
    required this.list,
    required this.dock,
  });

  final Widget header;
  final Widget notice;
  final Widget recovery;
  final Widget list;
  final Widget dock;

  @override
  Iterable<ChatPageSlot> get slots => ChatPageSlot.values;

  @override
  Widget childForSlot(ChatPageSlot slot) => switch (slot) {
    ChatPageSlot.header => header,
    ChatPageSlot.notice => notice,
    ChatPageSlot.recovery => recovery,
    ChatPageSlot.list => list,
    ChatPageSlot.dock => dock,
  };

  @override
  SlottedContainerRenderObjectMixin<ChatPageSlot, RenderBox> createRenderObject(
    BuildContext context,
  ) => RenderChatPageColumn();
}

class RenderChatPageColumn extends RenderBox
    with
        SlottedContainerRenderObjectMixin<ChatPageSlot, RenderBox>,
        DebugOverflowIndicatorMixin {
  double _overflow = 0;

  static Offset _offsetOf(RenderBox child) =>
      (child.parentData! as BoxParentData).offset;

  @override
  void performLayout() {
    size = constraints.biggest;
    final double width = size.width;
    final BoxConstraints free = BoxConstraints(maxWidth: width);
    double taken = 0;
    for (final ChatPageSlot slot in const <ChatPageSlot>[
      ChatPageSlot.header,
      ChatPageSlot.recovery,
      ChatPageSlot.dock,
    ]) {
      final RenderBox child = childForSlot(slot)!;
      child.layout(free, parentUsesSize: true);
      taken += child.size.height;
    }
    final RenderBox notice = childForSlot(ChatPageSlot.notice)!;
    final double room = size.height - taken;
    notice.layout(
      BoxConstraints(
        maxWidth: width,
        maxHeight: math.max(room, notice.getMinIntrinsicHeight(width)),
      ),
      parentUsesSize: true,
    );
    taken += notice.size.height;
    childForSlot(ChatPageSlot.list)!.layout(
      BoxConstraints(maxWidth: width).copyWith(
        minHeight: math.max(0, size.height - taken),
        maxHeight: math.max(0, size.height - taken),
      ),
      parentUsesSize: true,
    );
    _overflow = math.max(0, taken - size.height);

    double y = 0;
    for (final ChatPageSlot slot in ChatPageSlot.values) {
      final RenderBox child = childForSlot(slot)!;
      (child.parentData! as BoxParentData).offset = Offset(
        (width - child.size.width) / 2,
        y,
      );
      y += child.size.height;
    }
  }

  @override
  void paint(PaintingContext context, Offset offset) {
    for (final ChatPageSlot slot in ChatPageSlot.values) {
      final RenderBox child = childForSlot(slot)!;
      context.paintChild(child, _offsetOf(child) + offset);
    }
    assert(() {
      if (_overflow > precisionErrorTolerance) {
        paintOverflowIndicator(
          context,
          offset,
          Offset.zero & size,
          Offset.zero & Size(size.width, size.height + _overflow),
        );
      }
      return true;
    }());
  }

  @override
  bool hitTestChildren(BoxHitTestResult result, {required Offset position}) {
    for (final ChatPageSlot slot in ChatPageSlot.values.reversed) {
      final RenderBox child = childForSlot(slot)!;
      if (result.addWithPaintOffset(
        offset: _offsetOf(child),
        position: position,
        hitTest: (BoxHitTestResult r, Offset p) =>
            child.hitTest(r, position: p),
      )) {
        return true;
      }
    }
    return false;
  }
}

/// [Padding] whose top and bottom shrink from [padding] towards [least] when
/// the height it is given is short. Given enough, or no limit at all, it is
/// [Padding] exactly.
class GivingPadding extends SingleChildRenderObjectWidget {
  const GivingPadding({
    super.key,
    required this.padding,
    required this.least,
    required Widget super.child,
  });

  final EdgeInsets padding;

  /// The least blank kept above and below.
  final double least;

  @override
  RenderGivingPadding createRenderObject(BuildContext context) =>
      RenderGivingPadding(padding, least);

  @override
  void updateRenderObject(
    BuildContext context,
    RenderGivingPadding renderObject,
  ) => renderObject
    ..padding = padding
    ..least = least;
}

class RenderGivingPadding extends RenderShiftedBox {
  RenderGivingPadding(this._padding, this._least) : super(null);

  EdgeInsets _padding;
  set padding(EdgeInsets v) {
    if (v == _padding) return;
    _padding = v;
    markNeedsLayout();
  }

  double _least;
  set least(double v) {
    if (v == _least) return;
    _least = v;
    markNeedsLayout();
  }

  double get _leastTop => math.min(_padding.top, _least);
  double get _leastBottom => math.min(_padding.bottom, _least);

  double _inner(double width) => math.max(0, width - _padding.horizontal);

  @override
  double computeMinIntrinsicWidth(double height) =>
      child!.getMinIntrinsicWidth(double.infinity) + _padding.horizontal;

  @override
  double computeMaxIntrinsicWidth(double height) =>
      child!.getMaxIntrinsicWidth(double.infinity) + _padding.horizontal;

  @override
  double computeMinIntrinsicHeight(double width) =>
      child!.getMinIntrinsicHeight(_inner(width)) + _leastTop + _leastBottom;

  @override
  double computeMaxIntrinsicHeight(double width) =>
      child!.getMaxIntrinsicHeight(_inner(width)) + _padding.vertical;

  @override
  void performLayout() {
    child!.layout(
      constraints.deflate(
        _padding.copyWith(top: _leastTop, bottom: _leastBottom),
      ),
      parentUsesSize: true,
    );
    final double blank = _padding.vertical;
    final double spare = blank - _leastTop - _leastBottom;
    final double given =
        (constraints.maxHeight - child!.size.height - _leastTop - _leastBottom)
            .clamp(0, spare)
            .toDouble();
    final double part = spare == 0 ? 0 : given / spare;
    final double top = _leastTop + (_padding.top - _leastTop) * part;
    (child!.parentData! as BoxParentData).offset = Offset(_padding.left, top);
    size = constraints.constrain(
      Size(
        child!.size.width + _padding.horizontal,
        child!.size.height + _leastTop + _leastBottom + given,
      ),
    );
  }
}
