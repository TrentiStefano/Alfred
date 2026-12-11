import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'floating_surface.dart';
import 'desktop_menu_bar.dart';
import 'profile_client.dart' show AgentSummary;

/// Persistent navigation around a live Thread and an on-demand Settings view.
class DesktopShell extends StatefulWidget {
  const DesktopShell({
    super.key,
    required this.agent,
    required this.onEditAgent,
    required this.showNavigation,
    required this.menuPlatform,
    required this.detailsVisible,
    required this.toggleThreadDetails,
    required this.toggleTheme,
    required this.thread,
    required this.settings,
    this.onProfile,
    this.onShoppingList,
    this.shoppingListPinned = false,
    this.onApprovals,
    this.onTriggers,
    this.approvalsCount = 0,
    this.settingsRequest = 0,
    this.subagents = const <AgentSummary>[],
    this.selectedSubagentId,
    this.onSelectMainAgent,
    this.onSelectSubagent,
    this.onEditSubagent,
    this.delegatedSelected = false,
    this.onSelectDelegated,
  });

  final AgentAppearance agent;
  final VoidCallback onEditAgent;
  final bool showNavigation;
  final TargetPlatform? menuPlatform;
  final bool detailsVisible;
  final VoidCallback toggleThreadDetails;
  final VoidCallback? toggleTheme;
  final Widget thread;
  final Widget settings;
  final VoidCallback? onProfile;
  final VoidCallback? onShoppingList;
  final bool shoppingListPinned;

  /// Opens the Approvals inbox; its entry shows [approvalsCount] while any wait.
  final VoidCallback? onApprovals;
  final int approvalsCount;

  /// Opens the Triggers page.
  final VoidCallback? onTriggers;

  /// Shows [settings] whenever this changes, such as when a link elsewhere
  /// opens a page that lives in Settings.
  final int settingsRequest;

  /// The Profile's Subagents, listed under its Main Agent.
  final List<AgentSummary> subagents;

  /// The Subagent whose direct Thread is open; null for the Main Agent Thread.
  final String? selectedSubagentId;
  final VoidCallback? onSelectMainAgent;
  final ValueChanged<AgentSummary>? onSelectSubagent;

  /// Opens Edit Agent for one of [subagents].
  final ValueChanged<AgentSummary>? onEditSubagent;

  /// Whether the open Thread is the selected Subagent's delegated Thread
  /// rather than its direct one.
  final bool delegatedSelected;

  /// Opens a Subagent's read-only Thread of the Main Agent's questions.
  final ValueChanged<AgentSummary>? onSelectDelegated;

  @override
  State<DesktopShell> createState() => _DesktopShellState();
}

class _DesktopShellState extends State<DesktopShell> {
  bool _collapsed = false;
  bool _settingsSelected = false;

  @override
  void didUpdateWidget(DesktopShell oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.settingsRequest != oldWidget.settingsRequest) {
      _settingsSelected = true;
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    Widget pane = IndexedStack(
      index: _settingsSelected ? 1 : 0,
      sizing: StackFit.expand,
      children: <Widget>[
        ExcludeFocus(excluding: _settingsSelected, child: widget.thread),
        if (_settingsSelected) widget.settings else const SizedBox(),
      ],
    );
    if (widget.showNavigation) {
      pane = Padding(
        padding: const EdgeInsets.all(8),
        child: Material(
          color: colors.surface,
          clipBehavior: Clip.antiAlias,
          shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(AlfredRadii.panel),
            side: BorderSide(color: FloatingSurface.hairline(context)),
          ),
          child: pane,
        ),
      );
    }
    final Widget content = Row(
      children: <Widget>[
        if (widget.showNavigation)
          Material(
            color: colors.surfaceContainerLow,
            child: SafeArea(
              right: false,
              child: SizedBox(
                width: _collapsed ? 60 : 240,
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.stretch,
                  children: <Widget>[
                    if (widget.menuPlatform == null) ...<Widget>[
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
                              onPressed: _toggleNavigation,
                            ),
                          ],
                        ),
                      ),
                      const SizedBox(height: 4),
                    ],
                    Expanded(
                      child: ListView(
                        padding: const EdgeInsets.all(8),
                        children: <Widget>[
                          if (!_collapsed)
                            Padding(
                              padding: const EdgeInsets.fromLTRB(8, 6, 8, 6),
                              child: Row(
                                children: <Widget>[
                                  if (widget.menuPlatform != null) ...<Widget>[
                                    const AgentAvatarImage(size: 20),
                                    const SizedBox(width: 8),
                                  ],
                                  Text(
                                    'Agents',
                                    style: Theme.of(context)
                                        .textTheme
                                        .labelMedium
                                        ?.copyWith(
                                          color: colors.onSurfaceVariant,
                                        ),
                                  ),
                                ],
                              ),
                            ),
                          _editableAgent(
                            onEdit: widget.onEditAgent,
                            child: _NavigationButton(
                              label: widget.agent.name,
                              icon: AgentAvatarImage(
                                avatar: widget.agent.avatar,
                                ink: widget.agent.ink,
                                size: 23,
                              ),
                              collapsed: _collapsed,
                              selected:
                                  !_settingsSelected &&
                                  widget.selectedSubagentId == null,
                              onPressed: _selectMainAgent,
                            ),
                          ),
                          for (final AgentSummary subagent
                              in widget.subagents) ...<Widget>[
                            _editableAgent(
                              onEdit: widget.onEditSubagent == null
                                  ? null
                                  : () => widget.onEditSubagent!(subagent),
                              child: _NavigationButton(
                                label: subagent.appearance.name,
                                icon: AgentAvatarImage(
                                  avatar: subagent.appearance.avatar,
                                  ink: subagent.appearance.ink,
                                  size: 23,
                                ),
                                collapsed: _collapsed,
                                selected:
                                    !_settingsSelected &&
                                    widget.selectedSubagentId == subagent.id &&
                                    !widget.delegatedSelected,
                                onPressed: () {
                                  _selectSettings(false);
                                  widget.onSelectSubagent?.call(subagent);
                                },
                              ),
                            ),
                            if (subagent.delegatedThreadId != null)
                              Padding(
                                key: ValueKey<String>(
                                  'delegated-${subagent.id}',
                                ),
                                padding: EdgeInsets.only(
                                  left: _collapsed ? 0 : 20,
                                ),
                                child: _NavigationButton(
                                  label:
                                      '${subagent.appearance.name}: Delegated from ${widget.agent.name}',
                                  icon: Icon(
                                    PhosphorIconsLight.arrowBendDownRight,
                                    size: 18,
                                    color: subagent.appearance.ink.color,
                                  ),
                                  collapsed: _collapsed,
                                  selected:
                                      !_settingsSelected &&
                                      widget.selectedSubagentId ==
                                          subagent.id &&
                                      widget.delegatedSelected,
                                  onPressed: () {
                                    _selectSettings(false);
                                    widget.onSelectDelegated?.call(subagent);
                                  },
                                ),
                              ),
                          ],
                        ],
                      ),
                    ),
                    const SizedBox(height: 8),
                    Padding(
                      padding: const EdgeInsets.all(8),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.stretch,
                        children: <Widget>[
                          _NavigationButton(
                            label: 'Settings',
                            icon: const Icon(PhosphorIconsLight.gear, size: 20),
                            collapsed: _collapsed,
                            selected: _settingsSelected,
                            onPressed: () => _selectSettings(true),
                          ),
                          if (widget.onApprovals
                              case final VoidCallback onApprovals)
                            _NavigationButton(
                              label: widget.approvalsCount == 0
                                  ? 'Approvals'
                                  : 'Approvals (${widget.approvalsCount})',
                              icon: const Icon(
                                PhosphorIconsLight.handPalm,
                                size: 20,
                              ),
                              collapsed: _collapsed,
                              selected: false,
                              onPressed: () {
                                _selectSettings(false);
                                onApprovals();
                              },
                            ),
                          if (widget.onTriggers
                              case final VoidCallback onTriggers)
                            _NavigationButton(
                              label: 'Triggers',
                              icon: const Icon(
                                PhosphorIconsLight.clock,
                                size: 20,
                              ),
                              collapsed: _collapsed,
                              selected: false,
                              onPressed: () {
                                _selectSettings(false);
                                onTriggers();
                              },
                            ),
                          if (widget.onProfile
                              case final VoidCallback onProfile)
                            _NavigationButton(
                              label: 'Profile',
                              icon: const Icon(
                                Icons.account_circle_outlined,
                                size: 20,
                              ),
                              collapsed: _collapsed,
                              selected: false,
                              onPressed: onProfile,
                            ),
                          if (widget.shoppingListPinned &&
                              widget.onShoppingList != null)
                            _NavigationButton(
                              label: 'Shopping List',
                              icon: const Icon(
                                Icons.shopping_basket_outlined,
                                size: 20,
                              ),
                              collapsed: _collapsed,
                              selected: false,
                              onPressed: widget.onShoppingList!,
                            ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        Expanded(child: pane),
      ],
    );
    final TargetPlatform? platform = widget.menuPlatform;
    final bool dark = Theme.of(context).brightness == Brightness.dark;
    return Scaffold(
      backgroundColor: colors.surfaceContainerLow,
      body: platform == null
          ? content
          : DesktopMenuBar(
              platform: platform,
              navigationCollapsed: _collapsed,
              toggleNavigation: widget.showNavigation
                  ? _toggleNavigation
                  : null,
              openSettings: () => _selectSettings(true),
              agentCommands: <DesktopMenuCommand>[
                DesktopMenuCommand(
                  'thread',
                  'Main Agent Thread',
                  PhosphorIconsLight.chatCircle,
                  _selectMainAgent,
                ),
                DesktopMenuCommand(
                  'editAgent',
                  'Edit Agent…',
                  PhosphorIconsLight.pencilSimple,
                  () {
                    if (ModalRoute.isCurrentOf(context) == true) {
                      _editOpenAgent();
                    }
                  },
                ),
              ],
              viewCommands: <DesktopMenuCommand>[
                DesktopMenuCommand(
                  'navigation',
                  _collapsed ? 'Expand navigation' : 'Collapse navigation',
                  _collapsed
                      ? PhosphorIconsLight.caretDoubleRight
                      : PhosphorIconsLight.caretDoubleLeft,
                  widget.showNavigation ? _toggleNavigation : null,
                ),
                DesktopMenuCommand(
                  'details',
                  widget.detailsVisible
                      ? 'Hide Thread details'
                      : 'Show Thread details',
                  PhosphorIconsLight.sidebarSimple,
                  widget.showNavigation
                      ? () {
                          _selectSettings(false);
                          widget.toggleThreadDetails();
                        }
                      : null,
                ),
                DesktopMenuCommand(
                  'theme',
                  dark ? 'Use light theme' : 'Use dark theme',
                  dark ? PhosphorIconsLight.sun : PhosphorIconsLight.moonStars,
                  widget.toggleTheme,
                ),
              ],
              child: content,
            ),
    );
  }

  void _toggleNavigation() => setState(() => _collapsed = !_collapsed);

  void _selectMainAgent() {
    _selectSettings(false);
    widget.onSelectMainAgent?.call();
  }

  void _selectSettings(bool selected) {
    setState(() => _settingsSelected = selected);
  }

  /// Edits the Agent whose Thread is open.
  void _editOpenAgent() {
    final AgentSummary? open = widget.subagents
        .where((AgentSummary agent) => agent.id == widget.selectedSubagentId)
        .firstOrNull;
    if (open == null) {
      widget.onEditAgent();
    } else {
      widget.onEditSubagent?.call(open);
    }
  }

  /// An Agent's row, whose context menu (right-click, the Menu key or
  /// Shift+F10) offers Edit Agent when [onEdit] is set.
  Widget _editableAgent({
    required VoidCallback? onEdit,
    required Widget child,
  }) {
    if (onEdit == null) return child;
    return CallbackShortcuts(
      bindings: <ShortcutActivator, VoidCallback>{
        const SingleActivator(LogicalKeyboardKey.contextMenu): onEdit,
        const SingleActivator(LogicalKeyboardKey.f10, shift: true): onEdit,
      },
      child: GestureDetector(
        onSecondaryTapUp: (TapUpDetails details) =>
            _showAgentMenu(details.globalPosition, onEdit),
        child: child,
      ),
    );
  }

  Future<void> _showAgentMenu(Offset position, VoidCallback onEdit) async {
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
    if (edit == true && mounted) onEdit();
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
              borderRadius: BorderRadius.circular(AlfredRadii.navRow),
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
