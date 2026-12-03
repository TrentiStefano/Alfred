import 'dart:async';
import 'dart:ui' show AppExitType;

import 'package:flutter/foundation.dart'
    show defaultTargetPlatform, kIsWeb, listEquals;
import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'desktop_title_bar.dart';

TargetPlatform? get desktopMenuPlatform => kIsWeb
    ? null
    : switch (defaultTargetPlatform) {
        TargetPlatform.linux ||
        TargetPlatform.macOS ||
        TargetPlatform.windows => defaultTargetPlatform,
        _ => null,
      };

class DesktopMenuCommand {
  const DesktopMenuCommand(this.id, this.label, this.icon, this.onSelected);

  final String id;
  final String label;
  final IconData icon;
  final VoidCallback? onSelected;

  MenuItemButton get button => MenuItemButton(
    leadingIcon: Icon(icon, size: 18),
    onPressed: onSelected,
    child: Text(label),
  );
}

class DesktopMenuBar extends StatefulWidget {
  const DesktopMenuBar({
    super.key,
    required this.platform,
    required this.navigationCollapsed,
    required this.toggleNavigation,
    required this.openSettings,
    required this.agentCommands,
    required this.viewCommands,
    required this.child,
  });

  final TargetPlatform platform;
  final bool navigationCollapsed;
  final VoidCallback? toggleNavigation;
  final VoidCallback? openSettings;
  final List<DesktopMenuCommand> agentCommands;
  final List<DesktopMenuCommand> viewCommands;
  final Widget child;

  @override
  State<DesktopMenuBar> createState() => _DesktopMenuBarState();
}

class _DesktopMenuBarState extends State<DesktopMenuBar> {
  List<PlatformMenuItem>? _macMenus;
  List<Object?>? _hostConfiguration;
  bool _windowsMaximized = false;
  String? _windowsHoveredControl;

  @override
  void initState() {
    super.initState();
    if (widget.platform == TargetPlatform.windows ||
        widget.platform == TargetPlatform.linux) {
      desktopTitleBarChannel.setMethodCallHandler(_handleTitleBarEvent);
    }
  }

  @override
  void dispose() {
    if (widget.platform == TargetPlatform.windows ||
        widget.platform == TargetPlatform.linux) {
      desktopTitleBarChannel.setMethodCallHandler(null);
    }
    super.dispose();
  }

  Future<void> _handleTitleBarEvent(MethodCall call) async {
    if (call.method == 'captionState' &&
        widget.platform == TargetPlatform.windows) {
      final Map<Object?, Object?> state =
          call.arguments as Map<Object?, Object?>;
      setState(() {
        _windowsMaximized = state['maximized'] == true;
        _windowsHoveredControl = state['hovered'] as String?;
      });
    } else if (call.method == 'command' &&
        widget.platform == TargetPlatform.linux) {
      final Object? command = call.arguments;
      if (command == 'settings') {
        widget.openSettings?.call();
      } else {
        for (final DesktopMenuCommand item in <DesktopMenuCommand>[
          ...widget.agentCommands,
          ...widget.viewCommands,
        ]) {
          if (item.id == command) {
            item.onSelected?.call();
            break;
          }
        }
      }
    }
  }

  @override
  void didUpdateWidget(DesktopMenuBar oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!listEquals(_menuState(oldWidget), _menuState(widget))) {
      _macMenus = null;
    }
  }

  List<(String, bool)> _menuState(DesktopMenuBar bar) =>
      <DesktopMenuCommand>[...bar.agentCommands, ...bar.viewCommands]
          .map(
            (DesktopMenuCommand item) => (item.label, item.onSelected != null),
          )
          .toList();

  @override
  Widget build(BuildContext context) {
    if (widget.platform == TargetPlatform.macOS) {
      return PlatformMenuBar(
        menus: _macMenus ??= _buildMacMenus(),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: <Widget>[
            DesktopTitleBar(
              leadingInset: macWindowControlsWidth,
              navigationCollapsed: widget.navigationCollapsed,
              toggleNavigation: widget.toggleNavigation,
            ),
            Expanded(child: widget.child),
          ],
        ),
      );
    }

    const SingleActivator settingsShortcut = SingleActivator(
      LogicalKeyboardKey.comma,
      control: true,
    );
    final ColorScheme colors = Theme.of(context).colorScheme;
    _configureHost(colors.brightness);
    return CallbackShortcuts(
      bindings: <ShortcutActivator, VoidCallback>{
        if (widget.openSettings case final VoidCallback openSettings)
          settingsShortcut: openSettings,
      },
      child: widget.platform == TargetPlatform.linux
          ? widget.child
          : Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                DesktopTitleBar(
                  navigationCollapsed: widget.navigationCollapsed,
                  toggleNavigation: widget.toggleNavigation,
                  trailing: widget.platform == TargetPlatform.windows
                      ? _windowsCaptionControls(colors)
                      : null,
                  commands: MenuBar(
                    style: MenuStyle(
                      backgroundColor: WidgetStatePropertyAll<Color>(
                        colors.surfaceContainerLow,
                      ),
                      elevation: const WidgetStatePropertyAll<double>(0),
                      padding: const WidgetStatePropertyAll<EdgeInsetsGeometry>(
                        EdgeInsets.symmetric(horizontal: 6),
                      ),
                      shape: const WidgetStatePropertyAll<OutlinedBorder>(
                        RoundedRectangleBorder(),
                      ),
                    ),
                    children: <Widget>[
                      SubmenuButton(
                        menuChildren: <Widget>[
                          MenuItemButton(
                            leadingIcon: const Icon(
                              PhosphorIconsLight.gear,
                              size: 18,
                            ),
                            shortcut: settingsShortcut,
                            onPressed: widget.openSettings,
                            child: const Text('Settings'),
                          ),
                          ...widget.agentCommands.map(
                            (DesktopMenuCommand item) => item.button,
                          ),
                          const Divider(height: 8),
                          MenuItemButton(
                            leadingIcon: const Icon(
                              PhosphorIconsLight.signOut,
                              size: 18,
                            ),
                            onPressed: () => unawaited(
                              ServicesBinding.instance.exitApplication(
                                AppExitType.cancelable,
                              ),
                            ),
                            child: const Text('Quit Alfred'),
                          ),
                        ],
                        child: const Text('File'),
                      ),
                      SubmenuButton(
                        menuChildren: widget.viewCommands
                            .map((DesktopMenuCommand item) => item.button)
                            .toList(),
                        child: const Text('View'),
                      ),
                    ],
                  ),
                ),
                Expanded(child: widget.child),
              ],
            ),
    );
  }

  void _configureHost(Brightness brightness) {
    final Map<String, Object?> configuration = <String, Object?>{
      'dark': brightness == Brightness.dark,
      if (widget.platform == TargetPlatform.linux)
        for (final DesktopMenuCommand item
            in widget.viewCommands) ...<String, Object?>{
          '${item.id}Label': item.label,
          '${item.id}Enabled': item.onSelected != null,
        },
    };
    final List<Object?> next = configuration.values.toList();
    if (listEquals(next, _hostConfiguration)) return;
    _hostConfiguration = next;
    configureDesktopTitleBar(configuration);
  }

  Widget _windowsCaptionControls(ColorScheme colors) {
    return Row(
      children: <Widget>[
        _windowsCaptionButton(
          colors,
          'minimize',
          'Minimize',
          PhosphorIconsLight.minus,
        ),
        _windowsCaptionButton(
          colors,
          'maximize',
          _windowsMaximized ? 'Restore' : 'Maximize',
          _windowsMaximized
              ? PhosphorIconsLight.copySimple
              : PhosphorIconsLight.square,
        ),
        _windowsCaptionButton(colors, 'close', 'Close', PhosphorIconsLight.x),
      ],
    );
  }

  Widget _windowsCaptionButton(
    ColorScheme colors,
    String command,
    String label,
    IconData icon,
  ) {
    final bool hovered = _windowsHoveredControl == command;
    final bool closeHovered = hovered && command == 'close';
    return SizedBox(
      width: windowsCaptionButtonWidth,
      height: desktopTitleBarHeight,
      child: IconButton(
        tooltip: label,
        style: IconButton.styleFrom(
          backgroundColor: closeHovered
              ? const Color(0xffc42b1c)
              : hovered
              ? colors.secondaryContainer
              : null,
          foregroundColor: closeHovered ? Colors.white : colors.onSurface,
          shape: const RoundedRectangleBorder(),
        ),
        icon: Icon(icon, size: 15),
        onPressed: () => unawaited(
          desktopTitleBarChannel.invokeMethod<void>('windowCommand', command),
        ),
      ),
    );
  }

  List<PlatformMenuItem> _buildMacMenus() {
    const SelectionChangedCause keyboard = SelectionChangedCause.keyboard;
    return <PlatformMenuItem>[
      PlatformMenu(
        label: 'Alfred',
        menus: <PlatformMenuItem>[
          const PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.about,
          ),
          PlatformMenuItem(
            label: 'Settings…',
            shortcut: const SingleActivator(
              LogicalKeyboardKey.comma,
              meta: true,
            ),
            onSelected: widget.openSettings == null
                ? null
                : () => widget.openSettings?.call(),
          ),
          PlatformMenuItemGroup(
            members: _nativeCommands(() => widget.agentCommands),
          ),
          const PlatformMenuItemGroup(
            members: <PlatformMenuItem>[
              PlatformProvidedMenuItem(
                type: PlatformProvidedMenuItemType.servicesSubmenu,
              ),
              PlatformProvidedMenuItem(type: PlatformProvidedMenuItemType.hide),
              PlatformProvidedMenuItem(
                type: PlatformProvidedMenuItemType.hideOtherApplications,
              ),
              PlatformProvidedMenuItem(
                type: PlatformProvidedMenuItemType.showAllApplications,
              ),
            ],
          ),
          const PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.quit,
          ),
        ],
      ),
      const PlatformMenu(
        label: 'Edit',
        menus: <PlatformMenuItem>[
          PlatformMenuItem(
            label: 'Undo',
            onSelectedIntent: UndoTextIntent(keyboard),
          ),
          PlatformMenuItem(
            label: 'Redo',
            onSelectedIntent: RedoTextIntent(keyboard),
          ),
          PlatformMenuItemGroup(
            members: <PlatformMenuItem>[
              PlatformMenuItem(
                label: 'Cut',
                onSelectedIntent: CopySelectionTextIntent.cut(keyboard),
              ),
              PlatformMenuItem(
                label: 'Copy',
                onSelectedIntent: CopySelectionTextIntent.copy,
              ),
              PlatformMenuItem(
                label: 'Paste',
                onSelectedIntent: PasteTextIntent(keyboard),
              ),
              PlatformMenuItem(
                label: 'Select All',
                onSelectedIntent: SelectAllTextIntent(keyboard),
              ),
            ],
          ),
        ],
      ),
      PlatformMenu(
        label: 'View',
        menus: <PlatformMenuItem>[
          ..._nativeCommands(() => widget.viewCommands),
          const PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.toggleFullScreen,
          ),
        ],
      ),
      const PlatformMenu(
        label: 'Window',
        menus: <PlatformMenuItem>[
          PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.minimizeWindow,
          ),
          PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.zoomWindow,
          ),
          PlatformProvidedMenuItem(
            type: PlatformProvidedMenuItemType.arrangeWindowsInFront,
          ),
        ],
      ),
    ];
  }

  // Keep the host menu stable while the Thread rebuilds on incoming messages.
  List<PlatformMenuItem> _nativeCommands(
    List<DesktopMenuCommand> Function() commands,
  ) {
    final List<DesktopMenuCommand> entries = commands();
    return List<PlatformMenuItem>.generate(entries.length, (int index) {
      final DesktopMenuCommand item = entries[index];
      return PlatformMenuItem(
        label: item.label,
        onSelected: item.onSelected == null
            ? null
            : () => commands()[index].onSelected?.call(),
      );
    });
  }
}
