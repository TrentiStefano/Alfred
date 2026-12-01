import 'package:flutter/material.dart';

/// Persistent navigation around a live Thread and an on-demand Settings view.
class DesktopShell extends StatefulWidget {
  const DesktopShell({
    super.key,
    required this.agentName,
    required this.thread,
    required this.settings,
  });

  final String agentName;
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
                      child: Align(
                        alignment: _collapsed
                            ? Alignment.center
                            : Alignment.centerRight,
                        child: IconButton(
                          tooltip: _collapsed
                              ? 'Expand navigation'
                              : 'Collapse navigation',
                          icon: Icon(
                            _collapsed
                                ? Icons.keyboard_double_arrow_right
                                : Icons.keyboard_double_arrow_left,
                            size: 20,
                          ),
                          onPressed: () => setState(() {
                            _collapsed = !_collapsed;
                          }),
                        ),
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
                          _NavigationButton(
                            label: widget.agentName,
                            icon: Icons.smart_toy_outlined,
                            collapsed: _collapsed,
                            selected: !_settingsSelected,
                            onPressed: () => _selectSettings(false),
                          ),
                        ],
                      ),
                    ),
                    const Divider(height: 1),
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: _NavigationButton(
                        label: 'Settings',
                        icon: Icons.settings_outlined,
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
  final IconData icon;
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
              ? Icon(icon, size: 20)
              : Row(
                  children: <Widget>[
                    Icon(icon, size: 20),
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
