import 'package:material_ui/material_ui.dart';

import 'theme_controller.dart';
import 'theme_spec.dart';
import 'theme_tokens.dart';

class _TokenMetadata {
  const _TokenMetadata(this.key, this.label, this.category, this.getter);

  final String key;
  final String label;
  final String category;
  final Color Function(AlfredTokens) getter;
}

final List<_TokenMetadata> _editableTokens = <_TokenMetadata>[
  _TokenMetadata('background', 'Background', 'Surfaces', (t) => t.background),
  _TokenMetadata('surface', 'Surface', 'Surfaces', (t) => t.surface),
  _TokenMetadata(
    'surfaceElevated',
    'Elevated Surface',
    'Surfaces',
    (t) => t.surfaceElevated,
  ),
  _TokenMetadata('border', 'Border', 'Borders', (t) => t.border),
  _TokenMetadata(
    'borderStrong',
    'Strong Border',
    'Borders',
    (t) => t.borderStrong,
  ),
  _TokenMetadata('textPrimary', 'Primary Text', 'Text', (t) => t.textPrimary),
  _TokenMetadata(
    'textSecondary',
    'Secondary Text',
    'Text',
    (t) => t.textSecondary,
  ),
  _TokenMetadata('textMuted', 'Muted Text', 'Text', (t) => t.textMuted),
  _TokenMetadata('accent', 'Accent', 'Accents', (t) => t.accent),
  _TokenMetadata(
    'accentContrast',
    'Accent Contrast',
    'Accents',
    (t) => t.accentContrast,
  ),
  _TokenMetadata('focusRing', 'Focus Ring', 'Accents', (t) => t.focusRing),
  _TokenMetadata('success', 'Success', 'Status', (t) => t.success),
  _TokenMetadata('warning', 'Warning', 'Status', (t) => t.warning),
  _TokenMetadata('danger', 'Danger', 'Status', (t) => t.danger),
  _TokenMetadata('info', 'Info', 'Status', (t) => t.info),
  _TokenMetadata('userBubble', 'User Bubble', 'Chat', (t) => t.userBubble),
];

const List<String> _curatedSwatches = <String>[
  '#11111B',
  '#181825',
  '#1E1E2E',
  '#313244',
  '#45475A',
  '#CDD6F4',
  '#EFF1F5',
  '#FFFFFF',
  '#89B4FA',
  '#74C7EC',
  '#94E2D5',
  '#A6E3A1',
  '#F9E2AF',
  '#FAB387',
  '#F38BA8',
  '#CBA6F7',
  '#24638A',
  '#5F9FC5',
  '#15803D',
  '#B45309',
  '#B91C1C',
  '#40A02B',
  '#1E66F5',
  '#8839EF',
];

class ThemeEditorDialog extends StatefulWidget {
  const ThemeEditorDialog({super.key, required this.controller});

  final ThemeController controller;

  @override
  State<ThemeEditorDialog> createState() => _ThemeEditorDialogState();
}

class _ThemeEditorDialogState extends State<ThemeEditorDialog> {
  late String _baseThemeId;
  late String _variant;
  late TextEditingController _nameController;
  late TextEditingController _searchController;
  final Map<String, String> _colorOverrides = <String, String>{};
  String _searchQuery = '';
  bool _saving = false;

  @override
  void initState() {
    super.initState();
    final active = widget.controller.activeSpec;
    _baseThemeId = active.id;
    _variant = active.variant;
    _nameController = TextEditingController(text: '${active.name} Custom');
    _searchController = TextEditingController();
  }

  @override
  void dispose() {
    _nameController.dispose();
    _searchController.dispose();
    super.dispose();
  }

  String _colorHex(Color c) =>
      '#${c.toARGB32().toRadixString(16).padLeft(8, '0').substring(2)}';

  ThemeSpec _draftSpec() {
    final rawName = _nameController.text.trim();
    final name = rawName.isEmpty ? 'Custom Theme' : rawName;
    final slug = name
        .toLowerCase()
        .replaceAll(RegExp(r'[^a-z0-9_-]'), '-')
        .replaceAll(RegExp(r'-+'), '-')
        .replaceAll(RegExp(r'^-|-$'), '');
    return ThemeSpec(
      schemaVersion: 1,
      id: 'custom-${slug.isEmpty ? 'theme' : slug}',
      name: name,
      author: 'Custom',
      variant: _variant,
      extendsTheme: _baseThemeId,
      rawColors: Map<String, dynamic>.from(_colorOverrides),
    );
  }

  AlfredTokens _resolvedPreviewTokens() {
    final base =
        widget.controller.repository.getTheme(_baseThemeId) ??
        widget.controller.activeSpec;
    return base.merge(_draftSpec()).toTokens();
  }

  Future<void> _pickColor(_TokenMetadata meta, Color currentColor) async {
    final hexController = TextEditingController(text: _colorHex(currentColor));
    String? pickedHex = await showDialog<String>(
      context: context,
      builder: (ctx) {
        Color previewColor = currentColor;
        return StatefulBuilder(
          builder: (ctx, setDialogState) {
            return AlertDialog(
              title: Text('Edit ${meta.label}'),
              content: SizedBox(
                width: 320,
                child: Column(
                  mainAxisSize: MainAxisSize.min,
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    Row(
                      children: <Widget>[
                        Container(
                          width: 36,
                          height: 36,
                          decoration: BoxDecoration(
                            color: previewColor,
                            borderRadius: BorderRadius.circular(8),
                            border: Border.all(
                              color: Theme.of(ctx).colorScheme.outline,
                            ),
                          ),
                        ),
                        const SizedBox(width: 12),
                        Expanded(
                          child: TextField(
                            controller: hexController,
                            decoration: const InputDecoration(
                              labelText: 'Hex (#RRGGBB or #RRGGBBAA)',
                              isDense: true,
                            ),
                            onChanged: (value) {
                              final parsed = parseHexColor(value);
                              if (parsed != null) {
                                setDialogState(() => previewColor = parsed);
                              }
                            },
                          ),
                        ),
                      ],
                    ),
                    const SizedBox(height: 14),
                    Wrap(
                      spacing: 8,
                      runSpacing: 8,
                      children: _curatedSwatches
                          .map((hex) {
                            final swatchColor = parseHexColor(hex)!;
                            return InkWell(
                              borderRadius: BorderRadius.circular(6),
                              onTap: () {
                                hexController.text = hex;
                                setDialogState(
                                  () => previewColor = swatchColor,
                                );
                              },
                              child: Container(
                                width: 28,
                                height: 28,
                                decoration: BoxDecoration(
                                  color: swatchColor,
                                  borderRadius: BorderRadius.circular(6),
                                  border: Border.all(
                                    color: Theme.of(ctx)
                                        .colorScheme
                                        .outlineVariant,
                                  ),
                                ),
                              ),
                            );
                          })
                          .toList(growable: false),
                    ),
                  ],
                ),
              ),
              actions: <Widget>[
                TextButton(
                  onPressed: () => Navigator.of(ctx).pop(),
                  child: const Text('Cancel'),
                ),
                FilledButton(
                  onPressed: () {
                    final parsed = parseHexColor(hexController.text);
                    if (parsed != null) {
                      Navigator.of(ctx).pop(hexController.text.trim());
                    }
                  },
                  child: const Text('Apply'),
                ),
              ],
            );
          },
        );
      },
    );
    hexController.dispose();
    if (pickedHex != null && mounted) {
      setState(() => _colorOverrides[meta.key] = pickedHex);
    }
  }

  Future<void> _saveAndApply() async {
    setState(() => _saving = true);
    try {
      final base =
          widget.controller.repository.getTheme(_baseThemeId) ??
          widget.controller.activeSpec;
      final resolved = base.merge(_draftSpec());
      await widget.controller.saveCustomTheme(resolved, activate: true);
      if (mounted) Navigator.of(context).pop();
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final themes = widget.controller.availableThemes;
    final tokens = _resolvedPreviewTokens();
    final previewTheme =
        (widget.controller.repository.getTheme(_baseThemeId) ??
                widget.controller.activeSpec)
            .merge(_draftSpec())
            .toThemeData();

    final filtered = _editableTokens
        .where((meta) {
          if (_searchQuery.isEmpty) return true;
          final q = _searchQuery.toLowerCase();
          return meta.label.toLowerCase().contains(q) ||
              meta.key.toLowerCase().contains(q) ||
              meta.category.toLowerCase().contains(q);
        })
        .toList(growable: false);

    return Dialog(
      child: ConstrainedBox(
        constraints: const BoxConstraints(maxWidth: 680, maxHeight: 680),
        child: Padding(
          padding: const EdgeInsets.all(20),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              Text(
                'Theme Editor',
                style: Theme.of(context).textTheme.titleLarge,
              ),
              const SizedBox(height: 12),
              Row(
                children: <Widget>[
                  Expanded(
                    child: DropdownButtonFormField<String>(
                      initialValue: themes.any((t) => t.id == _baseThemeId)
                          ? _baseThemeId
                          : themes.first.id,
                      decoration: const InputDecoration(
                        labelText: 'Base theme',
                        isDense: true,
                      ),
                      items: themes
                          .map(
                            (t) => DropdownMenuItem<String>(
                              value: t.id,
                              child: Text(t.name),
                            ),
                          )
                          .toList(growable: false),
                      onChanged: (value) {
                        if (value == null) return;
                        final selected = widget.controller.repository.getTheme(
                          value,
                        );
                        setState(() {
                          _baseThemeId = value;
                          if (selected != null) _variant = selected.variant;
                        });
                      },
                    ),
                  ),
                  const SizedBox(width: 12),
                  Expanded(
                    child: TextField(
                      controller: _nameController,
                      decoration: const InputDecoration(
                        labelText: 'Theme name',
                        isDense: true,
                      ),
                      onChanged: (_) => setState(() {}),
                    ),
                  ),
                  const SizedBox(width: 12),
                  DropdownButtonFormField<String>(
                    initialValue: _variant,
                    decoration: const InputDecoration(
                      labelText: 'Variant',
                      isDense: true,
                    ),
                    items: const <DropdownMenuItem<String>>[
                      DropdownMenuItem<String>(
                        value: 'light',
                        child: Text('Light'),
                      ),
                      DropdownMenuItem<String>(
                        value: 'dark',
                        child: Text('Dark'),
                      ),
                    ],
                    onChanged: (value) {
                      if (value != null) setState(() => _variant = value);
                    },
                  ),
                ],
              ),
              const SizedBox(height: 12),
              Theme(
                data: previewTheme,
                child: Builder(
                  builder: (previewCtx) {
                    final pt = previewCtx.tokens;
                    return Container(
                      padding: const EdgeInsets.all(12),
                      decoration: BoxDecoration(
                        color: pt.background,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: pt.border),
                      ),
                      child: Row(
                        children: <Widget>[
                          Expanded(
                            child: Column(
                              crossAxisAlignment: CrossAxisAlignment.start,
                              children: <Widget>[
                                Text(
                                  'Live preview',
                                  style: TextStyle(
                                    color: pt.textPrimary,
                                    fontWeight: FontWeight.w600,
                                  ),
                                ),
                                const SizedBox(height: 2),
                                Text(
                                  'Surfaces, text and accent update as you edit.',
                                  style: TextStyle(
                                    color: pt.textSecondary,
                                    fontSize: 12,
                                  ),
                                ),
                              ],
                            ),
                          ),
                          const SizedBox(width: 12),
                          Container(
                            padding: const EdgeInsets.symmetric(
                              horizontal: 12,
                              vertical: 6,
                            ),
                            decoration: BoxDecoration(
                              color: pt.accent,
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Text(
                              'Accent',
                              style: TextStyle(
                                color: pt.accentContrast,
                                fontWeight: FontWeight.w600,
                                fontSize: 12,
                              ),
                            ),
                          ),
                        ],
                      ),
                    );
                  },
                ),
              ),
              const SizedBox(height: 12),
              TextField(
                controller: _searchController,
                decoration: const InputDecoration(
                  hintText: 'Filter tokens…',
                  prefixIcon: Icon(Icons.search, size: 18),
                  isDense: true,
                ),
                onChanged: (value) => setState(() => _searchQuery = value),
              ),
              const SizedBox(height: 8),
              Expanded(
                child: ListView.separated(
                  itemCount: filtered.length,
                  separatorBuilder: (_, _) => const Divider(height: 1),
                  itemBuilder: (context, index) {
                    final meta = filtered[index];
                    final color = meta.getter(tokens);
                    final hex = _colorOverrides[meta.key] ?? _colorHex(color);
                    return ListTile(
                      dense: true,
                      leading: Container(
                        width: 24,
                        height: 24,
                        decoration: BoxDecoration(
                          color: color,
                          borderRadius: BorderRadius.circular(6),
                          border: Border.all(
                            color: Theme.of(context).colorScheme.outlineVariant,
                          ),
                        ),
                      ),
                      title: Text(meta.label),
                      subtitle: Text('${meta.category} • $hex'),
                      trailing: _colorOverrides.containsKey(meta.key)
                          ? IconButton(
                              tooltip: 'Reset',
                              icon: const Icon(Icons.undo, size: 18),
                              onPressed: () => setState(
                                () => _colorOverrides.remove(meta.key),
                              ),
                            )
                          : null,
                      onTap: () => _pickColor(meta, color),
                    );
                  },
                ),
              ),
              const SizedBox(height: 12),
              Row(
                mainAxisAlignment: MainAxisAlignment.end,
                children: <Widget>[
                  TextButton(
                    onPressed: _saving
                        ? null
                        : () => Navigator.of(context).pop(),
                    child: const Text('Cancel'),
                  ),
                  const SizedBox(width: 8),
                  FilledButton(
                    onPressed: _saving ? null : _saveAndApply,
                    child: Text(_saving ? 'Saving…' : 'Save & Apply'),
                  ),
                ],
              ),
            ],
          ),
        ),
      ),
    );
  }
}
