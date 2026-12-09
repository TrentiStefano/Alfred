import 'package:material_ui/material_ui.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';

class AgentEditor extends StatefulWidget {
  const AgentEditor({super.key, required this.appearance, this.onSave});

  final AgentAppearance appearance;
  final SaveAgentAppearance? onSave;

  @override
  State<AgentEditor> createState() => _AgentEditorState();
}

class _AgentEditorState extends State<AgentEditor> {
  late final TextEditingController _name = TextEditingController(
    text: widget.appearance.name,
  );
  late AgentAvatar _avatar = widget.appearance.avatar;
  late AgentInk _ink = widget.appearance.ink;
  bool _saving = false;
  String? _error;

  @override
  void dispose() {
    _name.dispose();
    super.dispose();
  }

  Future<void> _save() async {
    final SaveAgentAppearance? save = widget.onSave;
    final String name = _name.text.trim();
    if (save == null || name.isEmpty || _saving) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    try {
      final AgentAppearance saved = await save(
        AgentAppearance(name: name, avatar: _avatar, ink: _ink),
      );
      if (mounted) Navigator.of(context).pop(saved);
    } catch (error) {
      if (!mounted) return;
      setState(() {
        _saving = false;
        _error = error is DuplicateAgentName
            ? 'An Agent in this Profile already uses that name.'
            : 'Could not save Agent appearance. Try again.';
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final String name = _name.text.trim();
    final ThemeData theme = Theme.of(context);
    final RoundedRectangleBorder chipShape = RoundedRectangleBorder(
      borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
    );
    return PopScope(
      canPop: !_saving,
      child: AlertDialog(
        title: const Text('Edit Agent'),
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.dialog),
        ),
        scrollable: true,
        content: SizedBox(
          width: 360,
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Container(
                padding: const EdgeInsets.all(12),
                decoration: BoxDecoration(
                  color: theme.colorScheme.surfaceContainerLow,
                  borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
                  border: Border.all(color: theme.colorScheme.outlineVariant),
                ),
                child: Row(
                  children: <Widget>[
                    AgentAvatarImage(avatar: _avatar, ink: _ink, size: 44),
                    const SizedBox(width: 12),
                    Expanded(
                      child: Text(
                        name.isEmpty ? 'Agent preview' : name,
                        style: theme.textTheme.titleMedium,
                        overflow: TextOverflow.ellipsis,
                      ),
                    ),
                  ],
                ),
              ),
              const SizedBox(height: 16),
              TextField(
                controller: _name,
                enabled: !_saving,
                autofocus: true,
                textInputAction: TextInputAction.done,
                onChanged: (String _) => setState(() {}),
                decoration: InputDecoration(
                  labelText: 'Name',
                  errorText: name.isEmpty ? 'Enter an Agent name.' : null,
                ),
              ),
              const SizedBox(height: 16),
              Text('Avatar', style: theme.textTheme.labelLarge),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: <Widget>[
                  for (final AgentAvatar avatar in AgentAvatar.values)
                    Semantics(
                      selected: avatar == _avatar,
                      child: IconButton.outlined(
                        tooltip: avatar.label,
                        style: IconButton.styleFrom(
                          shape: chipShape,
                          side: BorderSide(
                            color: avatar == _avatar
                                ? theme.colorScheme.primary
                                : theme.colorScheme.outlineVariant,
                          ),
                        ),
                        onPressed: _saving
                            ? null
                            : () => setState(() => _avatar = avatar),
                        icon: AgentAvatarImage(
                          avatar: avatar,
                          ink: _ink,
                          size: 28,
                        ),
                      ),
                    ),
                ],
              ),
              const SizedBox(height: 16),
              Text('Color', style: theme.textTheme.labelLarge),
              const SizedBox(height: 8),
              Wrap(
                spacing: 8,
                runSpacing: 8,
                children: <Widget>[
                  for (final AgentInk ink in AgentInk.values)
                    ChoiceChip(
                      label: Text(ink.label),
                      selected: ink == _ink,
                      showCheckmark: false,
                      shape: chipShape,
                      avatar: SizedBox.square(
                        dimension: 12,
                        child: DecoratedBox(
                          decoration: BoxDecoration(
                            color: ink.color,
                            border: Border.all(
                              color: theme.colorScheme.outline,
                            ),
                            borderRadius: BorderRadius.circular(3),
                          ),
                        ),
                      ),
                      onSelected: _saving
                          ? null
                          : (bool _) => setState(() => _ink = ink),
                    ),
                ],
              ),
              if (widget.onSave == null || _error != null) ...<Widget>[
                const SizedBox(height: 12),
                Text(
                  _error ?? 'Saving is unavailable. You can preview changes.',
                ),
              ],
            ],
          ),
        ),
        actions: <Widget>[
          OutlinedButton(
            onPressed: _saving ? null : () => Navigator.of(context).pop(),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: widget.onSave == null || name.isEmpty || _saving
                ? null
                : _save,
            child: Text(_saving ? 'Saving…' : 'Save'),
          ),
        ],
      ),
    );
  }
}
