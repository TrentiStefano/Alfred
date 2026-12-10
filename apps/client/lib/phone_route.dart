import 'package:cupertino_ui/cupertino_ui.dart' show CupertinoPageRoute;
import 'package:material_ui/material_ui.dart';

import 'desktop_menu_bar.dart';

/// Width from which the layout is the wide one, with the Desktop shell.
const double kWideLayoutWidth = 720;

/// Whether [context] shows the phone layout: narrow, and not a Desktop app.
bool isPhoneLayout(BuildContext context) =>
    MediaQuery.sizeOf(context).width < kWideLayoutWidth &&
    desktopMenuPlatform == null;

/// Opens a secondary screen as a page stacked over the Thread.
///
/// The route is Cupertino-style on every platform: an interactive back swipe
/// that starts in the left edge strip (20 pt, or the left safe-area inset when
/// that is wider) drags the page with the finger, with the previous page
/// parallaxed underneath. A page that blocks popping, through a [PopScope],
/// also blocks the swipe.
Future<T?> pushPhonePage<T>(BuildContext context, WidgetBuilder builder) =>
    Navigator.of(context).push<T>(CupertinoPageRoute<T>(builder: builder));
