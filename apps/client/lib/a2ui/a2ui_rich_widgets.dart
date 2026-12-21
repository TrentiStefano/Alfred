import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/foundation.dart';
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';

import '../alfred_theme.dart';
import '../theme/theme_tokens.dart';

/// Maps semantic A2UI tone names to [AlfredTokens] colors.
Color a2uiToneColor(String? tone, AlfredTokens tokens) {
  return switch (tone) {
    'accent' => tokens.accent,
    'success' => tokens.success,
    'warning' => tokens.warning,
    'danger' => tokens.danger,
    _ => tokens.textSecondary,
  };
}

/// Formats numeric metric values without trailing `.0` when integral.
String a2uiFormatNumber(num value) {
  final double d = value.toDouble();
  if (d == d.roundToDouble()) return d.toInt().toString();
  return d.toStringAsFixed(1);
}

/// Single-metric stat/KPI tile styled with [AlfredTokens].
class A2uiStatCard extends StatelessWidget {
  const A2uiStatCard({
    super.key,
    required this.label,
    required this.value,
    this.delta,
    this.tone,
  });

  final String label;
  final String value;
  final String? delta;
  final String? tone;

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final Color toneColor = a2uiToneColor(tone, tokens);

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Text(
            label,
            maxLines: 2,
            overflow: TextOverflow.ellipsis,
            style: textTheme.bodySmall?.copyWith(color: tokens.textSecondary),
          ),
          const SizedBox(height: 4),
          Wrap(
            spacing: 6,
            runSpacing: 4,
            crossAxisAlignment: WrapCrossAlignment.center,
            children: <Widget>[
              Text(
                value,
                style: textTheme.titleMedium?.copyWith(
                  color: tokens.textPrimary,
                  fontWeight: FontWeight.w700,
                ),
              ),
              if (delta != null && delta!.isNotEmpty)
                Container(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 6,
                    vertical: 2,
                  ),
                  decoration: BoxDecoration(
                    color: toneColor.withValues(alpha: 0.14),
                    borderRadius: BorderRadius.circular(AlfredRadii.capsule),
                  ),
                  child: Text(
                    delta!,
                    style: textTheme.labelSmall?.copyWith(
                      color: toneColor,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
            ],
          ),
        ],
      ),
    );
  }
}

/// Labelled progress indicator styled with [AlfredTokens].
class A2uiProgressBar extends StatelessWidget {
  const A2uiProgressBar({
    super.key,
    this.label,
    required this.value,
    this.max = 100,
    this.showPercentage = true,
  });

  final String? label;
  final double value;
  final double max;
  final bool showPercentage;

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final double safeMax = max > 0 ? max : 100;
    final double fraction = (value / safeMax).clamp(0.0, 1.0);
    final int pct = (fraction * 100).round();

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if ((label != null && label!.isNotEmpty) || showPercentage)
            Padding(
              padding: const EdgeInsets.only(bottom: 8),
              child: Row(
                mainAxisAlignment: MainAxisAlignment.spaceBetween,
                children: <Widget>[
                  if (label != null && label!.isNotEmpty) ...<Widget>[
                    Flexible(
                      child: Text(
                        label!,
                        overflow: TextOverflow.ellipsis,
                        style: textTheme.bodySmall?.copyWith(
                          color: tokens.textSecondary,
                        ),
                      ),
                    ),
                    const SizedBox(width: 8),
                  ],
                  if (showPercentage)
                    Text(
                      '$pct%',
                      style: textTheme.labelMedium?.copyWith(
                        color: tokens.textPrimary,
                        fontWeight: FontWeight.w600,
                      ),
                    ),
                ],
              ),
            ),
          ClipRRect(
            borderRadius: BorderRadius.circular(AlfredRadii.capsule),
            child: LinearProgressIndicator(
              value: fraction,
              minHeight: 8,
              color: tokens.accent,
              backgroundColor: tokens.border,
            ),
          ),
        ],
      ),
    );
  }
}

/// Syntax-styled code block with language pill and clipboard copy action.
class A2uiCodeBlock extends StatefulWidget {
  const A2uiCodeBlock({super.key, required this.code, this.language});

  final String code;
  final String? language;

  @override
  State<A2uiCodeBlock> createState() => _A2uiCodeBlockState();
}

class _A2uiCodeBlockState extends State<A2uiCodeBlock> {
  bool _copied = false;
  Timer? _resetTimer;

  @override
  void dispose() {
    _resetTimer?.cancel();
    super.dispose();
  }

  void _copyCode() {
    unawaited(Clipboard.setData(ClipboardData(text: widget.code)));
    _resetTimer?.cancel();
    setState(() => _copied = true);
    _resetTimer = Timer(const Duration(seconds: 2), () {
      if (mounted) setState(() => _copied = false);
    });
  }

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final String langLabel =
        (widget.language != null && widget.language!.trim().isNotEmpty)
        ? widget.language!.trim()
        : 'code';

    return Container(
      decoration: BoxDecoration(
        color: tokens.background,
        borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 6),
            decoration: BoxDecoration(
              color: tokens.surface,
              borderRadius: const BorderRadius.vertical(
                top: Radius.circular(AlfredRadii.innerBlock - 1),
              ),
              border: Border(bottom: BorderSide(color: tokens.border)),
            ),
            child: Row(
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: <Widget>[
                Flexible(
                  child: Text(
                    langLabel,
                    overflow: TextOverflow.ellipsis,
                    style: textTheme.labelSmall?.copyWith(
                      fontFamily: tokens.monoFontFamily,
                      color: tokens.textSecondary,
                    ),
                  ),
                ),
                TextButton.icon(
                  onPressed: _copyCode,
                  style: TextButton.styleFrom(
                    foregroundColor: _copied ? tokens.success : tokens.accent,
                    padding: const EdgeInsets.symmetric(
                      horizontal: 8,
                      vertical: 4,
                    ),
                    minimumSize: Size.zero,
                    tapTargetSize: MaterialTapTargetSize.shrinkWrap,
                  ),
                  icon: Icon(_copied ? Icons.check : Icons.copy, size: 14),
                  label: Text(_copied ? 'Copied' : 'Copy'),
                ),
              ],
            ),
          ),
          SingleChildScrollView(
            scrollDirection: Axis.horizontal,
            padding: const EdgeInsets.all(12),
            child: SelectableText(
              widget.code,
              style: textTheme.bodySmall?.copyWith(
                fontFamily: tokens.monoFontFamily,
                color: tokens.textPrimary,
                height: 1.45,
              ),
            ),
          ),
        ],
      ),
    );
  }
}

/// Column metadata for [A2uiTable].
class A2uiTableColumn {
  const A2uiTableColumn({
    required this.key,
    required this.label,
    this.sortable = true,
  });

  final String key;
  final String label;
  final bool sortable;
}

/// Shared sort and filter state for an [A2uiTable].
class A2uiTableState {
  const A2uiTableState({
    this.filterQuery = '',
    this.sortKey,
    this.sortAscending = true,
  });

  final String filterQuery;
  final String? sortKey;
  final bool sortAscending;

  A2uiTableState copyWith({
    String? filterQuery,
    String? sortKey,
    bool clearSortKey = false,
    bool? sortAscending,
  }) {
    return A2uiTableState(
      filterQuery: filterQuery ?? this.filterQuery,
      sortKey: clearSortKey ? null : (sortKey ?? this.sortKey),
      sortAscending: sortAscending ?? this.sortAscending,
    );
  }

  @override
  bool operator ==(Object other) =>
      identical(this, other) ||
      other is A2uiTableState &&
          other.filterQuery == filterQuery &&
          other.sortKey == sortKey &&
          other.sortAscending == sortAscending;

  @override
  int get hashCode => Object.hash(filterQuery, sortKey, sortAscending);
}

/// Sortable, filterable tabular data view styled with [AlfredTokens].
class A2uiTable extends StatefulWidget {
  const A2uiTable({
    super.key,
    required this.columns,
    required this.rows,
    this.filterable = false,
    this.filterPlaceholder,
    this.emptyText,
    this.tableState,
    this.onTableStateChanged,
    this.rowIds,
    this.selectedRowIds = const <String>{},
    this.onToggleRow,
  });

  final List<A2uiTableColumn> columns;
  final List<Map<String, Object?>> rows;
  final bool filterable;
  final String? filterPlaceholder;
  final String? emptyText;
  final A2uiTableState? tableState;
  final ValueChanged<A2uiTableState>? onTableStateChanged;

  /// A stable id for each of [rows], in the same order, so a tapped row can be
  /// selected and spoken about ("the second one").
  final List<String>? rowIds;
  final Set<String> selectedRowIds;
  final ValueChanged<String>? onToggleRow;

  /// The indexes into [rows] of the rows [state] shows, in display order:
  /// filtered by the query, then sorted by the chosen column.
  static List<int> visibleRowIndexes(
    List<Map<String, Object?>> rows,
    List<A2uiTableColumn> columns,
    A2uiTableState state,
  ) {
    final String query = state.filterQuery.trim().toLowerCase();
    final List<int> filtered = <int>[
      for (int i = 0; i < rows.length; i++)
        if (query.isEmpty ||
            columns.any((A2uiTableColumn col) {
              final Object? cell = rows[i][col.key];
              return cell != null &&
                  cell.toString().toLowerCase().contains(query);
            }))
          i,
    ];
    final String? sortKey = state.sortKey;
    if (sortKey == null) return filtered;
    // A stable sort: equal cells keep their stored order.
    return List<int>.of(filtered)..sort((int a, int b) {
      final int cmp = _compareCells(rows[a][sortKey], rows[b][sortKey]);
      final int directed = state.sortAscending ? cmp : -cmp;
      return directed != 0 ? directed : a.compareTo(b);
    });
  }

  static int _compareCells(Object? a, Object? b) {
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    final num? aNum = a is num ? a : num.tryParse(a.toString());
    final num? bNum = b is num ? b : num.tryParse(b.toString());
    if (aNum != null && bNum != null) return aNum.compareTo(bNum);
    return a.toString().toLowerCase().compareTo(b.toString().toLowerCase());
  }

  @override
  State<A2uiTable> createState() => _A2uiTableState();
}

class _A2uiTableState extends State<A2uiTable> {
  final TextEditingController _filterController = TextEditingController();
  A2uiTableState _localState = const A2uiTableState();

  A2uiTableState get _state => widget.tableState ?? _localState;

  @override
  void initState() {
    super.initState();
    _filterController.text = _state.filterQuery;
  }

  @override
  void didUpdateWidget(covariant A2uiTable oldWidget) {
    super.didUpdateWidget(oldWidget);
    final String next = _state.filterQuery;
    if (widget.tableState != null && _filterController.text != next) {
      _filterController.value = _filterController.value.copyWith(
        text: next,
        selection: TextSelection.collapsed(offset: next.length),
        composing: TextRange.empty,
      );
    }
  }

  @override
  void dispose() {
    _filterController.dispose();
    super.dispose();
  }

  void _updateState(A2uiTableState next) {
    if (widget.onTableStateChanged != null) {
      widget.onTableStateChanged!(next);
    } else {
      setState(() => _localState = next);
    }
  }

  void _toggleSort(String key) {
    final A2uiTableState current = _state;
    if (current.sortKey == key) {
      _updateState(current.copyWith(sortAscending: !current.sortAscending));
    } else {
      _updateState(current.copyWith(sortKey: key, sortAscending: true));
    }
  }

  List<int> _visibleIndexes() =>
      A2uiTable.visibleRowIndexes(widget.rows, widget.columns, _state);

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final A2uiTableState state = _state;
    final List<int> visible = _visibleIndexes();
    final List<String>? rowIds = widget.rowIds;
    final ValueChanged<String>? onToggleRow = widget.onToggleRow;
    final bool selectable = rowIds != null && onToggleRow != null;

    return Container(
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if (widget.filterable)
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 10, 10, 4),
              child: TextField(
                controller: _filterController,
                style: textTheme.bodySmall?.copyWith(color: tokens.textPrimary),
                decoration: InputDecoration(
                  hintText: widget.filterPlaceholder ?? 'Filter...',
                  prefixIcon: Icon(
                    Icons.search,
                    size: 16,
                    color: tokens.textMuted,
                  ),
                  isDense: true,
                  contentPadding: const EdgeInsets.symmetric(
                    horizontal: 10,
                    vertical: 8,
                  ),
                  border: OutlineInputBorder(
                    borderSide: BorderSide(color: tokens.borderStrong),
                  ),
                ),
                onChanged: (String value) {
                  _updateState(state.copyWith(filterQuery: value));
                },
              ),
            ),
          if (visible.isEmpty)
            Padding(
              padding: const EdgeInsets.all(14),
              child: Text(
                widget.emptyText ?? 'No matching rows.',
                style: textTheme.bodySmall?.copyWith(color: tokens.textMuted),
              ),
            )
          else
            LayoutBuilder(
              builder: (BuildContext context, BoxConstraints constraints) {
                return SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: ConstrainedBox(
                    constraints: BoxConstraints(minWidth: constraints.maxWidth),
                    child: DataTable(
                      headingRowHeight: 38,
                      dataRowMinHeight: 36,
                      dataRowMaxHeight: 48,
                      horizontalMargin: 12,
                      columnSpacing: 16,
                      showCheckboxColumn: false,
                      headingTextStyle: textTheme.labelMedium?.copyWith(
                        color: tokens.textSecondary,
                        fontWeight: FontWeight.w600,
                      ),
                      dataTextStyle: textTheme.bodySmall?.copyWith(
                        color: tokens.textPrimary,
                      ),
                      columns: <DataColumn>[
                        for (final A2uiTableColumn col in widget.columns)
                          DataColumn(
                            label: InkWell(
                              onTap: col.sortable
                                  ? () => _toggleSort(col.key)
                                  : null,
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: <Widget>[
                                  Text(col.label),
                                  if (col.sortable) ...<Widget>[
                                    const SizedBox(width: 4),
                                    Icon(
                                      state.sortKey == col.key
                                          ? (state.sortAscending
                                                ? Icons.arrow_upward
                                                : Icons.arrow_downward)
                                          : Icons.unfold_more,
                                      size: 14,
                                      color: state.sortKey == col.key
                                          ? tokens.accent
                                          : tokens.textMuted,
                                    ),
                                  ],
                                ],
                              ),
                            ),
                          ),
                      ],
                      rows: <DataRow>[
                        for (final int index in visible)
                          DataRow(
                            selected:
                                selectable &&
                                widget.selectedRowIds.contains(rowIds[index]),
                            onSelectChanged: selectable
                                ? (_) => onToggleRow(rowIds[index])
                                : null,
                            cells: <DataCell>[
                              for (final A2uiTableColumn col in widget.columns)
                                DataCell(
                                  Text(
                                    widget.rows[index][col.key]?.toString() ??
                                        '',
                                  ),
                                ),
                            ],
                          ),
                      ],
                    ),
                  ),
                );
              },
            ),
        ],
      ),
    );
  }
}

/// Data point rendered by [A2uiChart].
class A2uiChartPoint {
  const A2uiChartPoint({required this.label, required this.value});

  final String label;
  final double value;
}

/// Native custom-painted chart supporting `bar`, `line`, `pie`, and `donut`.
class A2uiChart extends StatelessWidget {
  const A2uiChart({
    super.key,
    required this.chartType,
    required this.series,
    this.title,
    this.valueSuffix = '',
  });

  final String chartType;
  final List<A2uiChartPoint> series;
  final String? title;
  final String valueSuffix;

  List<Color> _palette(AlfredTokens tokens) => <Color>[
    tokens.accent,
    tokens.info,
    tokens.success,
    tokens.warning,
    tokens.danger,
    tokens.syntaxFunction,
  ];

  @override
  Widget build(BuildContext context) {
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;
    final List<Color> palette = _palette(tokens);

    return Container(
      padding: const EdgeInsets.all(12),
      decoration: BoxDecoration(
        color: tokens.surface,
        borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
        border: Border.all(color: tokens.border),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: <Widget>[
          if (title != null && title!.isNotEmpty) ...<Widget>[
            Text(
              title!,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: textTheme.labelLarge?.copyWith(
                color: tokens.textPrimary,
                fontWeight: FontWeight.w600,
              ),
            ),
            const SizedBox(height: 10),
          ],
          if (series.isEmpty)
            Text(
              'No chart data.',
              style: textTheme.bodySmall?.copyWith(color: tokens.textMuted),
            )
          else if (chartType == 'pie' || chartType == 'donut')
            _buildPieOrDonut(tokens, textTheme, palette)
          else
            _buildCartesian(tokens, textTheme, palette),
        ],
      ),
    );
  }

  Widget _buildCartesian(
    AlfredTokens tokens,
    TextTheme textTheme,
    List<Color> palette,
  ) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        SizedBox(
          height: 120,
          child: CustomPaint(
            painter: _CartesianChartPainter(
              chartType: chartType,
              series: series,
              palette: palette,
              gridColor: tokens.border,
              surfaceBg: tokens.surfaceElevated,
            ),
          ),
        ),
        const SizedBox(height: 6),
        Row(
          children: <Widget>[
            for (final A2uiChartPoint point in series)
              Expanded(
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  children: <Widget>[
                    Text(
                      '${a2uiFormatNumber(point.value)}$valueSuffix',
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      textAlign: TextAlign.center,
                      style: textTheme.labelSmall?.copyWith(
                        color: tokens.textPrimary,
                      ),
                    ),
                    Text(
                      point.label,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      textAlign: TextAlign.center,
                      style: textTheme.labelSmall?.copyWith(
                        color: tokens.textMuted,
                      ),
                    ),
                  ],
                ),
              ),
          ],
        ),
      ],
    );
  }

  Widget _buildPieOrDonut(
    AlfredTokens tokens,
    TextTheme textTheme,
    List<Color> palette,
  ) {
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        SizedBox(
          height: 112,
          width: 112,
          child: CustomPaint(
            painter: _PieChartPainter(
              series: series,
              palette: palette,
              donutHoleColor: chartType == 'donut' ? tokens.surface : null,
            ),
          ),
        ),
        const SizedBox(height: 10),
        Wrap(
          spacing: 10,
          runSpacing: 6,
          alignment: WrapAlignment.center,
          children: <Widget>[
            for (int i = 0; i < series.length; i++)
              Row(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Container(
                    width: 8,
                    height: 8,
                    decoration: BoxDecoration(
                      color: palette[i % palette.length],
                      shape: BoxShape.circle,
                    ),
                  ),
                  const SizedBox(width: 4),
                  Text(
                    '${series[i].label} (${a2uiFormatNumber(series[i].value)}$valueSuffix)',
                    style: textTheme.labelSmall?.copyWith(
                      color: tokens.textSecondary,
                    ),
                  ),
                ],
              ),
          ],
        ),
      ],
    );
  }
}

class _CartesianChartPainter extends CustomPainter {
  _CartesianChartPainter({
    required this.chartType,
    required this.series,
    required this.palette,
    required this.gridColor,
    required this.surfaceBg,
  });

  final String chartType;
  final List<A2uiChartPoint> series;
  final List<Color> palette;
  final Color gridColor;
  final Color surfaceBg;

  @override
  void paint(Canvas canvas, Size size) {
    if (series.isEmpty || size.width <= 0 || size.height <= 0) return;

    final Paint gridPaint = Paint()
      ..color = gridColor
      ..strokeWidth = 1;
    for (int i = 0; i <= 2; i++) {
      final double y = size.height * (i / 2);
      canvas.drawLine(Offset(0, y), Offset(size.width, y), gridPaint);
    }

    final double maxVal = series.fold<double>(
      0,
      (double prev, A2uiChartPoint p) => math.max(prev, p.value),
    );
    final double minVal = math.min(
      0,
      series.fold<double>(
        0,
        (double prev, A2uiChartPoint p) => math.min(prev, p.value),
      ),
    );
    final double range = (maxVal - minVal) <= 0 ? 1.0 : (maxVal - minVal);
    final double slotWidth = size.width / series.length;

    if (chartType == 'line') {
      final List<Offset> points = <Offset>[
        for (int i = 0; i < series.length; i++)
          Offset(
            slotWidth * (i + 0.5),
            size.height - ((series[i].value - minVal) / range) * size.height,
          ),
      ];
      final Color lineColor = palette.first;
      if (points.length >= 2) {
        final Path area = Path()
          ..moveTo(points.first.dx, size.height)
          ..lineTo(points.first.dx, points.first.dy);
        final Path line = Path()..moveTo(points.first.dx, points.first.dy);
        for (int i = 1; i < points.length; i++) {
          area.lineTo(points[i].dx, points[i].dy);
          line.lineTo(points[i].dx, points[i].dy);
        }
        area
          ..lineTo(points.last.dx, size.height)
          ..close();
        canvas.drawPath(
          area,
          Paint()..color = lineColor.withValues(alpha: 0.14),
        );
        canvas.drawPath(
          line,
          Paint()
            ..color = lineColor
            ..strokeWidth = 2.5
            ..style = PaintingStyle.stroke,
        );
      }
      final Paint dotFill = Paint()..color = lineColor;
      final Paint dotCenter = Paint()..color = surfaceBg;
      for (final Offset pt in points) {
        canvas.drawCircle(pt, 4, dotFill);
        canvas.drawCircle(pt, 2, dotCenter);
      }
      return;
    }

    final double zeroY = size.height - ((0 - minVal) / range) * size.height;
    final double barWidth = math.min(28, slotWidth * 0.56);
    for (int i = 0; i < series.length; i++) {
      final double valueY =
          size.height - ((series[i].value - minVal) / range) * size.height;
      final double top = math.min(zeroY, valueY);
      final double bottom = math.max(zeroY, valueY);
      final double barHeight = math.max(2, bottom - top);
      final double left = slotWidth * (i + 0.5) - barWidth / 2;
      final bool negative = series[i].value < 0;
      final RRect rect = RRect.fromRectAndCorners(
        Rect.fromLTWH(
          left,
          negative ? zeroY : bottom - barHeight,
          barWidth,
          barHeight,
        ),
        topLeft: negative ? Radius.zero : const Radius.circular(4),
        topRight: negative ? Radius.zero : const Radius.circular(4),
        bottomLeft: negative ? const Radius.circular(4) : Radius.zero,
        bottomRight: negative ? const Radius.circular(4) : Radius.zero,
      );
      canvas.drawRRect(rect, Paint()..color = palette[i % palette.length]);
    }
  }

  @override
  bool shouldRepaint(covariant _CartesianChartPainter oldDelegate) {
    return oldDelegate.chartType != chartType ||
        oldDelegate.series != series ||
        oldDelegate.gridColor != gridColor ||
        oldDelegate.surfaceBg != surfaceBg ||
        !listEquals(oldDelegate.palette, palette);
  }
}

class _PieChartPainter extends CustomPainter {
  _PieChartPainter({
    required this.series,
    required this.palette,
    required this.donutHoleColor,
  });

  final List<A2uiChartPoint> series;
  final List<Color> palette;
  final Color? donutHoleColor;

  @override
  void paint(Canvas canvas, Size size) {
    final double total = series.fold<double>(
      0,
      (double sum, A2uiChartPoint p) => sum + math.max(0, p.value),
    );
    if (total <= 0) return;

    final Offset center = Offset(size.width / 2, size.height / 2);
    final double radius = math.min(size.width, size.height) / 2;
    final Rect rect = Rect.fromCircle(center: center, radius: radius);

    double startAngle = -math.pi / 2;
    for (int i = 0; i < series.length; i++) {
      final double positive = math.max(0, series[i].value);
      if (positive <= 0) continue;
      final double sweep = (positive / total) * 2 * math.pi;
      canvas.drawArc(
        rect,
        startAngle,
        sweep,
        true,
        Paint()..color = palette[i % palette.length],
      );
      startAngle += sweep;
    }

    final Color? hole = donutHoleColor;
    if (hole != null) {
      canvas.drawCircle(center, radius * 0.52, Paint()..color = hole);
    }
  }

  @override
  bool shouldRepaint(covariant _PieChartPainter oldDelegate) {
    return oldDelegate.series != series ||
        oldDelegate.donutHoleColor != donutHoleColor ||
        !listEquals(oldDelegate.palette, palette);
  }
}
