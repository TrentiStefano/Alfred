import 'dart:async';

import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'floating_surface.dart';

// Keep the interactive zones in sync with the Windows and macOS runners.
const double desktopTitleBarHeight = 40;
const double windowsTitleBarCommandsWidth = 184;
const double macWindowControlsWidth = 80;
const double windowsCaptionButtonWidth = 46;

const MethodChannel desktopTitleBarChannel = MethodChannel('alfred/title_bar');

class DesktopTitleBar extends StatelessWidget {
  const DesktopTitleBar({
    super.key,
    required this.navigationCollapsed,
    required this.toggleNavigation,
    this.leadingInset = 0,
    this.commands,
    this.trailing,
  });

  final bool navigationCollapsed;
  final VoidCallback? toggleNavigation;
  final double leadingInset;
  final Widget? commands;
  final Widget? trailing;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool highContrast = MediaQuery.highContrastOf(context);
    return FloatingSurface(
      border: Border(
        bottom: BorderSide(
          color: colors.outlineVariant.withValues(
            alpha: highContrast ? 1 : 0.6,
          ),
        ),
      ),
      child: SizedBox(
        height: desktopTitleBarHeight,
        child: Row(
          children: <Widget>[
            SizedBox(width: leadingInset),
            SizedBox.square(
              dimension: desktopTitleBarHeight,
              child: IconButton(
                tooltip: navigationCollapsed
                    ? 'Expand navigation'
                    : 'Collapse navigation',
                icon: Icon(
                  navigationCollapsed
                      ? PhosphorIconsLight.caretDoubleRight
                      : PhosphorIconsLight.caretDoubleLeft,
                  size: 20,
                ),
                onPressed: toggleNavigation,
              ),
            ),
            if (commands case final Widget menu)
              SizedBox(
                width: windowsTitleBarCommandsWidth - desktopTitleBarHeight,
                child: menu,
              ),
            const Spacer(),
            if (trailing case final Widget controls) controls,
          ],
        ),
      ),
    );
  }
}

void configureDesktopTitleBar(Map<String, Object?> configuration) {
  // The Widget tests and the web do not run desktop channel handlers.
  unawaited(_configure(configuration));
}

Future<void> _configure(Map<String, Object?> configuration) async {
  try {
    await desktopTitleBarChannel.invokeMethod<void>('configure', configuration);
  } on MissingPluginException {
    // Widget tests exercise the layout without the platform runner.
  }
}
