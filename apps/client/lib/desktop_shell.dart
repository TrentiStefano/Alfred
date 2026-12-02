import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';

/// Persistent navigation around a live Thread and an on-demand Settings view.
class DesktopShell extends StatefulWidget {
  const DesktopShell({
    super.key,
    required this.agent,
    required this.onEditAgent,
    required this.thread,
    required this.settings,
  });

  final AgentAppearance agent;
  final VoidCallback onEditAgent;
  final Widget thread;
  final Widget settings;

  @override
  State<DesktopShell> createState() => _DesktopShellState();
}

class _DesktopShellState extends State<DesktopShell> {
  bool _collapsed = false;
  bool _settingsSelected = false;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Scaffold(
      body: Row(
        children: <Widget>[
          Material(
            color: colors.surfaceContainerLow,
            child: SafeArea(
              right: false,
              child: SizedBox(
                width: _collapsed ? 56 : 204,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    SizedBox(
                      height: 48,
                      child: Row(
                        mainAxisAlignment: _collapsed
                            ? MainAxisAlignment.center
                            : MainAxisAlignment.spaceBetween,
                        children: <Widget>[
                          if (!_collapsed)
                            const Padding(
                              padding: EdgeInsets.only(left: 14),
                              child: AgentAvatarImage(size: 26),
                            ),
                          IconButton(
                            tooltip: _collapsed
                                ? 'Expand navigation'
                                : 'Collapse navigation',
                            icon: Icon(
                              _collapsed
                                  ? PhosphorIconsLight.caretDoubleRight
                                  : PhosphorIconsLight.caretDoubleLeft,
                              size: 20,
                            ),
                            onPressed: () => setState(() {
                              _collapsed = !_collapsed;
                            }),
                          ),
                        ],
                      ),
                    ),
                    const Divider(height: 1),
                    Expanded(
                      child: ListView(
                        padding: const EdgeInsets.all(8),
                        children: <Widget>[
                          if (!_collapsed)
                            Padding(
                              padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
                              child: Text(
                                'Agents',
                                style: Theme.of(context).textTheme.labelMedium
                                    ?.copyWith(color: colors.onSurfaceVariant),
                              ),
                            ),
                          CallbackShortcuts(
                            bindings: <ShortcutActivator, VoidCallback>{
                              const SingleActivator(
                                LogicalKeyboardKey.contextMenu,
                              ): widget.onEditAgent,
                              const SingleActivator(
                                LogicalKeyboardKey.f10,
                                shift: true,
                              ): widget.onEditAgent,
                            },
                            child: GestureDetector(
                              onSecondaryTapUp: (TapUpDetails details) =>
                                  _showAgentMenu(details.globalPosition),
                              child: _NavigationButton(
                                label: widget.agent.name,
                                icon: AgentAvatarImage(
                                  avatar: widget.agent.avatar,
                                  ink: widget.agent.ink,
                                  size: 23,
                                ),
                                collapsed: _collapsed,
                                selected: !_settingsSelected,
                                onPressed: () => _selectSettings(false),
                              ),
                            ),
                          ),
                        ],
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: _NavigationButton(
                        label: 'Settings',
                        icon: const Icon(PhosphorIconsLight.gear, size: 20),
                        collapsed: _collapsed,
                        selected: _settingsSelected,
                        onPressed: () => _selectSettings(true),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
          const VerticalDivider(width: 1),
          Expanded(
            child: IndexedStack(
              index: _settingsSelected ? 1 : 0,
              sizing: StackFit.expand,
              children: <Widget>[
                ExcludeFocus(
                  excluding: _settingsSelected,
                  child: widget.thread,
                ),
                if (_settingsSelected) widget.settings else const SizedBox(),
              ],
            ),
          ),
        ],
      ),
    );
  }

  void _selectSettings(bool selected) {
    setState(() => _settingsSelected = selected);
  }

  Future<void> _showAgentMenu(Offset position) async {
    final bool? edit = await showMenu<bool>(
      context: context,
      position: RelativeRect.fromSize(
        position & Size.zero,
        MediaQuery.sizeOf(context),
      ),
      items: const <PopupMenuEntry<bool>>[
        PopupMenuItem<bool>(
          value: true,
          child: Row(
            children: <Widget>[
              Icon(PhosphorIconsLight.pencilSimple, size: 18),
              SizedBox(width: 8),
              Text('Edit Agent'),
            ],
          ),
        ),
      ],
    );
    if (edit == true && mounted) widget.onEditAgent();
  }
}

class _NavigationButton extends StatelessWidget {
  const _NavigationButton({
    required this.label,
    required this.icon,
    required this.collapsed,
    required this.selected,
    required this.onPressed,
  });

  final String label;
  final Widget icon;
  final bool collapsed;
  final bool selected;
  final VoidCallback onPressed;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Tooltip(
      message: label,
      excludeFromSemantics: true,
      child: Semantics(
        label: collapsed ? label : null,
        selected: selected,
        child: TextButton(
          style: TextButton.styleFrom(
            alignment: collapsed ? Alignment.center : Alignment.centerLeft,
            minimumSize: const Size(0, 40),
            padding: EdgeInsets.symmetric(horizontal: collapsed ? 0 : 8),
            tapTargetSize: MaterialTapTargetSize.shrinkWrap,
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(4),
            ),
            backgroundColor: selected ? colors.secondaryContainer : null,
            foregroundColor: selected
                ? colors.onSecondaryContainer
                : colors.onSurfaceVariant,
          ),
          onPressed: onPressed,
          child: collapsed
              ? icon
              : Row(
                  children: <Widget>[
                    icon,
                    const SizedBox(width: 10),
                    Expanded(
                      child: Text(label, overflow: TextOverflow.ellipsis),
                    ),
                  ],
                ),
        ),
      ),
    );
  }
}
