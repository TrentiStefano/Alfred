import 'package:material_ui/material_ui.dart';

import '../alfred_theme.dart';
import '../theme/theme_tokens.dart';

/// Declarative A2UI v1.0 inline Surface renderer styled with [AlfredTokens].
class A2uiSurfaceView extends StatelessWidget {
  const A2uiSurfaceView({super.key, required this.surface, this.onAction});

  final Map<String, Object?> surface;
  final void Function(String actionName, Map<String, Object?> dataModel)?
  onAction;

  @override
  Widget build(BuildContext context) {
    final String? rootId = surface['root'] as String?;
    final List<Object?> rawComponents =
        (surface['components'] as List<Object?>?) ?? const <Object?>[];
    final Map<String, Object?> dataModel =
        surface['dataModel'] is Map<String, Object?>
        ? surface['dataModel']! as Map<String, Object?>
        : surface['dataModel'] is Map
        ? Map<String, Object?>.from(surface['dataModel']! as Map)
        : const <String, Object?>{};

    final Map<String, Map<String, Object?>> byId =
        <String, Map<String, Object?>>{};
    for (final Object? item in rawComponents) {
      if (item is Map) {
        final Map<String, Object?> comp = Map<String, Object?>.from(item);
        final String? id = comp['id'] as String?;
        if (id != null) byId[id] = comp;
      }
    }

    if (rootId == null || !byId.containsKey(rootId)) {
      return const SizedBox.shrink();
    }

    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: _buildNode(context, rootId, byId, dataModel, <String>{}),
    );
  }

  String _resolveText(Object? raw, Map<String, Object?> dataModel) {
    if (raw is String) return raw;
    if (raw is Map && raw['path'] is String) {
      final String path = (raw['path']! as String).trim();
      final List<String> segments = path
          .replaceFirst(RegExp(r'^/+'), '')
          .split(RegExp(r'[./]'))
          .where((String s) => s.isNotEmpty)
          .toList(growable: false);
      Object? cursor = dataModel;
      for (final String seg in segments) {
        if (cursor is Map && cursor.containsKey(seg)) {
          cursor = cursor[seg];
        } else {
          return '';
        }
      }
      return cursor?.toString() ?? '';
    }
    return '';
  }

  List<Widget> _childWidgets(
    BuildContext context,
    Map<String, Object?> comp,
    Map<String, Map<String, Object?>> byId,
    Map<String, Object?> dataModel,
    Set<String> visited,
  ) {
    final List<Object?> childIds =
        (comp['children'] as List<Object?>?) ?? const <Object?>[];
    return <Widget>[
      for (final Object? childId in childIds)
        if (childId is String)
          _buildNode(context, childId, byId, dataModel, visited),
    ];
  }

  Widget _buildNode(
    BuildContext context,
    String id,
    Map<String, Map<String, Object?>> byId,
    Map<String, Object?> dataModel,
    Set<String> visited,
  ) {
    if (visited.contains(id)) return const SizedBox.shrink();
    final Map<String, Object?>? comp = byId[id];
    if (comp == null) return const SizedBox.shrink();

    final Set<String> nextVisited = <String>{...visited, id};
    final String kind = comp['component'] as String? ?? '';
    final AlfredTokens tokens = context.tokens;
    final TextTheme textTheme = Theme.of(context).textTheme;

    switch (kind) {
      case 'Column':
        final double gap = (comp['gap'] as num?)?.toDouble() ?? 8;
        final List<Widget> children = _childWidgets(
          context,
          comp,
          byId,
          dataModel,
          nextVisited,
        );
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: _withVerticalGap(children, gap),
        );

      case 'Row':
        final double gap = (comp['gap'] as num?)?.toDouble() ?? 8;
        return Wrap(
          spacing: gap,
          runSpacing: gap,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: _childWidgets(context, comp, byId, dataModel, nextVisited),
        );

      case 'Card':
        final String? title = comp['title'] as String?;
        final String? childId = comp['child'] as String?;
        return Card(
          color: tokens.surfaceElevated,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.card),
            side: BorderSide(color: tokens.border),
          ),
          child: Padding(
            padding: const EdgeInsets.all(14),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: <Widget>[
                if (title != null && title.isNotEmpty) ...<Widget>[
                  Text(
                    title,
                    style: textTheme.titleSmall?.copyWith(
                      color: tokens.textPrimary,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                  const SizedBox(height: 10),
                ],
                if (childId != null)
                  _buildNode(context, childId, byId, dataModel, nextVisited),
              ],
            ),
          ),
        );

      case 'Text':
        final String text = _resolveText(comp['text'], dataModel);
        final String variant = comp['variant'] as String? ?? 'body';
        final TextStyle? style = switch (variant) {
          'headline' => textTheme.titleLarge?.copyWith(
            color: tokens.textPrimary,
            fontWeight: FontWeight.w700,
          ),
          'title' => textTheme.titleMedium?.copyWith(
            color: tokens.textPrimary,
            fontWeight: FontWeight.w600,
          ),
          'caption' => textTheme.bodySmall?.copyWith(
            color: tokens.textSecondary,
          ),
          _ => textTheme.bodyMedium?.copyWith(color: tokens.textPrimary),
        };
        return Text(text, style: style);

      case 'Markdown':
        final String text = _resolveText(comp['text'], dataModel);
        return SelectableText.rich(
          _parseInlineMarkdown(
            text,
            textTheme.bodyMedium?.copyWith(color: tokens.textPrimary) ??
                TextStyle(color: tokens.textPrimary),
            tokens,
          ),
        );

      case 'Badge':
        final String text = _resolveText(comp['text'], dataModel);
        final String tone = comp['tone'] as String? ?? 'neutral';
        final Color fg = switch (tone) {
          'accent' => tokens.accent,
          'success' => tokens.success,
          'warning' => tokens.warning,
          'danger' => tokens.danger,
          _ => tokens.textSecondary,
        };
        final Color bg = fg.withValues(alpha: 0.14);
        return Container(
          padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 4),
          decoration: BoxDecoration(
            color: bg,
            borderRadius: BorderRadius.circular(AlfredRadii.capsule),
            border: Border.all(color: fg.withValues(alpha: 0.35)),
          ),
          child: Text(
            text,
            style: textTheme.labelSmall?.copyWith(
              color: fg,
              fontWeight: FontWeight.w600,
            ),
          ),
        );

      case 'Button':
        final String label = _resolveText(comp['label'], dataModel);
        final bool primary = comp['primary'] as bool? ?? false;
        final Map<String, Object?>? action = comp['action'] is Map
            ? Map<String, Object?>.from(comp['action']! as Map)
            : null;
        final String? actionName = action?['name'] as String?;
        void handlePressed() {
          if (actionName != null) {
            onAction?.call(actionName, dataModel);
          }
        }
        return primary
            ? FilledButton(
                onPressed: actionName == null ? null : handlePressed,
                style: FilledButton.styleFrom(
                  backgroundColor: tokens.accent,
                  foregroundColor: tokens.accentContrast,
                ),
                child: Text(label),
              )
            : OutlinedButton(
                onPressed: actionName == null ? null : handlePressed,
                style: OutlinedButton.styleFrom(
                  foregroundColor: tokens.textPrimary,
                  side: BorderSide(color: tokens.borderStrong),
                ),
                child: Text(label),
              );

      default:
        return const SizedBox.shrink();
    }
  }

  TextSpan _parseInlineMarkdown(
    String input,
    TextStyle baseStyle,
    AlfredTokens tokens,
  ) {
    final List<InlineSpan> spans = <InlineSpan>[];
    final RegExp pattern = RegExp(r'(\*\*[^*]+\*\*|\*[^*]+\*|`[^`]+`)');
    int index = 0;
    for (final RegExpMatch match in pattern.allMatches(input)) {
      if (match.start > index) {
        spans.add(TextSpan(text: input.substring(index, match.start)));
      }
      final String token = match.group(0)!;
      if (token.startsWith('**') && token.endsWith('**')) {
        spans.add(
          TextSpan(
            text: token.substring(2, token.length - 2),
            style: const TextStyle(fontWeight: FontWeight.w700),
          ),
        );
      } else if (token.startsWith('*') && token.endsWith('*')) {
        spans.add(
          TextSpan(
            text: token.substring(1, token.length - 1),
            style: const TextStyle(fontStyle: FontStyle.italic),
          ),
        );
      } else if (token.startsWith('`') && token.endsWith('`')) {
        spans.add(
          TextSpan(
            text: token.substring(1, token.length - 1),
            style: TextStyle(
              fontFamily: tokens.monoFontFamily,
              backgroundColor: tokens.surface,
            ),
          ),
        );
      }
      index = match.end;
    }
    if (index < input.length) {
      spans.add(TextSpan(text: input.substring(index)));
    }
    return TextSpan(style: baseStyle, children: spans);
  }

  List<Widget> _withVerticalGap(List<Widget> items, double gap) {
    if (items.length <= 1 || gap <= 0) return items;
    final List<Widget> out = <Widget>[];
    for (int i = 0; i < items.length; i++) {
      if (i > 0) out.add(SizedBox(height: gap));
      out.add(items[i]);
    }
    return out;
  }
}
