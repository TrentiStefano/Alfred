import 'dart:async';
import 'dart:convert';

import 'package:material_ui/material_ui.dart';

import '../attachment_picker.dart';
import 'theme_controller.dart';
import 'theme_editor_dialog.dart';
import 'theme_spec.dart';

/// Per-user Appearance & Custom Theme card shown in Alfred's Settings screen.
class AppearanceSection extends StatefulWidget {
  const AppearanceSection({super.key, required this.controller, this.picker});

  final ThemeController controller;
  final AttachmentPicker? picker;

  @override
  State<AppearanceSection> createState() => _AppearanceSectionState();
}

class _AppearanceSectionState extends State<AppearanceSection> {
  String? _statusMessage;
  bool _importing = false;

  Future<void> _importThemeJson() async {
    setState(() {
      _importing = true;
      _statusMessage = null;
    });
    try {
      final picker = widget.picker ?? platformAttachmentPicker();
      final files = await picker.pick(AttachmentSource.files);
      if (files.isEmpty) return;
      final file = files.first;
      final content = utf8.decode(file.bytes);
      final spec = await widget.controller.importThemeJson(
        content,
        activate: true,
      );
      if (!mounted) return;
      setState(() {
        _statusMessage = 'Imported and applied "${spec.name}".';
      });
    } on FormatException catch (e) {
      if (!mounted) return;
      setState(() {
        _statusMessage = 'Invalid theme JSON: ${e.message}';
      });
    } catch (e) {
      if (!mounted) return;
      setState(() {
        _statusMessage = 'Could not import theme: $e';
      });
    } finally {
      if (mounted) setState(() => _importing = false);
    }
  }

  Future<void> _openEditor() async {
    await showDialog<void>(
      context: context,
      builder: (_) => ThemeEditorDialog(controller: widget.controller),
    );
  }

  @override
  Widget build(BuildContext context) {
    return ListenableBuilder(
      listenable: widget.controller,
      builder: (context, _) {
        final ctrl = widget.controller;
        final settings = ctrl.settings;
        final themes = ctrl.availableThemes;
        final lightThemes = themes
            .where((t) => t.variant == 'light')
            .toList(growable: false);
        final darkThemes = themes
            .where((t) => t.variant == 'dark')
            .toList(growable: false);
        final customThemes = themes
            .where((t) => ctrl.repository.isCustomTheme(t.id))
            .toList(growable: false);
        final colors = Theme.of(context).colorScheme;

        final String modeSelection = settings.useSystemTheme
            ? 'system'
            : (ctrl.brightness == Brightness.dark ? 'dark' : 'light');

        return Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                Row(
                  children: <Widget>[
                    Expanded(
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            'Appearance',
                            style: Theme.of(context).textTheme.titleMedium,
                          ),
                          const SizedBox(height: 2),
                          Text(
                            ctrl.canSync
                                ? 'Synced automatically across all your devices.'
                                : 'Choose a theme or import a VS Code / PiFrame JSON theme.',
                            style: Theme.of(context).textTheme.bodySmall
                                ?.copyWith(color: colors.onSurfaceVariant),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
                const SizedBox(height: 14),
                SegmentedButton<String>(
                  key: const ValueKey<String>('appearance-mode-segmented'),
                  segments: const <ButtonSegment<String>>[
                    ButtonSegment<String>(
                      value: 'system',
                      label: Text('System'),
                    ),
                    ButtonSegment<String>(value: 'light', label: Text('Light')),
                    ButtonSegment<String>(value: 'dark', label: Text('Dark')),
                  ],
                  selected: <String>{modeSelection},
                  onSelectionChanged: (selection) {
                    final next = selection.first;
                    if (next == 'system') {
                      unawaited(ctrl.setUseSystemTheme(true));
                    } else if (next == 'light') {
                      unawaited(
                        ctrl.selectTheme(
                          lightThemes.any(
                                (t) => t.id == settings.defaultLightThemeId,
                              )
                              ? settings.defaultLightThemeId
                              : 'alfred-light',
                        ),
                      );
                    } else {
                      unawaited(
                        ctrl.selectTheme(
                          darkThemes.any(
                                (t) => t.id == settings.defaultDarkThemeId,
                              )
                              ? settings.defaultDarkThemeId
                              : 'alfred-dark',
                        ),
                      );
                    }
                  },
                ),
                const SizedBox(height: 14),
                if (!settings.useSystemTheme) ...<Widget>[
                  _ThemeDropdown(
                    key: const ValueKey<String>('appearance-active-theme'),
                    label: 'Theme',
                    value: themes.any((t) => t.id == settings.activeThemeId)
                        ? settings.activeThemeId
                        : ctrl.activeSpec.id,
                    themes: themes,
                    onChanged: (id) {
                      if (id != null) unawaited(ctrl.selectTheme(id));
                    },
                  ),
                ] else ...<Widget>[
                  _ThemeDropdown(
                    key: const ValueKey<String>('appearance-light-theme'),
                    label: 'System Light Theme',
                    value:
                        lightThemes.any(
                          (t) => t.id == settings.defaultLightThemeId,
                        )
                        ? settings.defaultLightThemeId
                        : 'alfred-light',
                    themes: lightThemes,
                    onChanged: (id) {
                      if (id != null) unawaited(ctrl.setDefaultLightTheme(id));
                    },
                  ),
                  const SizedBox(height: 10),
                  _ThemeDropdown(
                    key: const ValueKey<String>('appearance-dark-theme'),
                    label: 'System Dark Theme',
                    value:
                        darkThemes.any(
                          (t) => t.id == settings.defaultDarkThemeId,
                        )
                        ? settings.defaultDarkThemeId
                        : 'alfred-dark',
                    themes: darkThemes,
                    onChanged: (id) {
                      if (id != null) unawaited(ctrl.setDefaultDarkTheme(id));
                    },
                  ),
                ],
                const SizedBox(height: 14),
                Wrap(
                  spacing: 10,
                  runSpacing: 10,
                  children: <Widget>[
                    FilledButton.tonalIcon(
                      key: const ValueKey<String>('appearance-import-json'),
                      onPressed: _importing ? null : _importThemeJson,
                      icon: const Icon(Icons.upload_file, size: 18),
                      label: Text(
                        _importing ? 'Importing…' : 'Import Theme JSON',
                      ),
                    ),
                    OutlinedButton.icon(
                      key: const ValueKey<String>('appearance-open-editor'),
                      onPressed: _openEditor,
                      icon: const Icon(Icons.palette_outlined, size: 18),
                      label: const Text('Theme Editor'),
                    ),
                  ],
                ),
                if (customThemes.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 14),
                  Text(
                    'Custom & Imported Themes',
                    style: Theme.of(context).textTheme.labelMedium
                        ?.copyWith(color: colors.onSurfaceVariant),
                  ),
                  const SizedBox(height: 8),
                  Wrap(
                    spacing: 8,
                    runSpacing: 8,
                    children: customThemes
                        .map(
                          (t) => InputChip(
                            label: Text(t.name),
                            selected: ctrl.activeSpec.id == t.id,
                            onSelected: (_) =>
                                unawaited(ctrl.selectTheme(t.id)),
                            onDeleted: () =>
                                unawaited(ctrl.deleteCustomTheme(t.id)),
                          ),
                        )
                        .toList(growable: false),
                  ),
                ],
                if (_statusMessage != null) ...<Widget>[
                  const SizedBox(height: 10),
                  Text(
                    _statusMessage!,
                    style: Theme.of(context).textTheme.bodySmall
                        ?.copyWith(color: colors.onSurfaceVariant),
                  ),
                ],
                if (ctrl.error != null) ...<Widget>[
                  const SizedBox(height: 8),
                  Text(
                    ctrl.error!,
                    style: Theme.of(context).textTheme.bodySmall
                        ?.copyWith(color: colors.error),
                  ),
                ],
                if (ctrl.diagnostics.isNotEmpty) ...<Widget>[
                  const SizedBox(height: 8),
                  Text(
                    ctrl.diagnostics.join('\n'),
                    style: Theme.of(context).textTheme.bodySmall
                        ?.copyWith(color: colors.onSurfaceVariant),
                  ),
                ],
              ],
            ),
          ),
        );
      },
    );
  }
}

class _ThemeDropdown extends StatelessWidget {
  const _ThemeDropdown({
    super.key,
    required this.label,
    required this.value,
    required this.themes,
    required this.onChanged,
  });

  final String label;
  final String value;
  final List<ThemeSpec> themes;
  final ValueChanged<String?> onChanged;

  @override
  Widget build(BuildContext context) {
    return DropdownButtonFormField<String>(
      initialValue: value,
      isExpanded: true,
      decoration: InputDecoration(labelText: label, isDense: true),
      items: themes
          .map(
            (t) => DropdownMenuItem<String>(
              value: t.id,
              child: Text(
                '${t.name} (${t.variant})',
                overflow: TextOverflow.ellipsis,
              ),
            ),
          )
          .toList(growable: false),
      onChanged: onChanged,
    );
  }
}
