import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'agent_appearance.dart';
import 'alfred_theme.dart';
import 'thread_screen.dart';
import 'ws_client.dart';

export 'health_screen.dart' show HealthCheckScreen;

class AlfredApp extends StatefulWidget {
  const AlfredApp({
    super.key,
    required this.daemonBaseUri,
    this.httpClient,
    this.webSocketChannelFactory,
    this.requestIdGenerator,
    this.reconnectDelay,
    this.maxReconnectAttempts = 5,
    this.saveAgentAppearance,
  });

  final Uri daemonBaseUri;
  final http.Client? httpClient;
  final WebSocketChannelFactory? webSocketChannelFactory;
  final String Function()? requestIdGenerator;
  final ReconnectDelayBuilder? reconnectDelay;
  final int maxReconnectAttempts;
  final SaveAgentAppearance? saveAgentAppearance;

  @override
  State<AlfredApp> createState() => _AlfredAppState();
}

class _AlfredAppState extends State<AlfredApp> {
  ThemeMode _themeMode = ThemeMode.light;

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'Alfred',
      debugShowCheckedModeBanner: false,
      theme: alfredTheme(Brightness.light),
      darkTheme: alfredTheme(Brightness.dark),
      themeMode: _themeMode,
      home: ThreadScreen(
        daemonBaseUri: widget.daemonBaseUri,
        httpClient: widget.httpClient,
        webSocketChannelFactory: widget.webSocketChannelFactory,
        requestIdGenerator: widget.requestIdGenerator,
        reconnectDelay: widget.reconnectDelay,
        maxReconnectAttempts: widget.maxReconnectAttempts,
        saveAgentAppearance: widget.saveAgentAppearance,
        toggleTheme: () => setState(() {
          _themeMode = _themeMode == ThemeMode.light
              ? ThemeMode.dark
              : ThemeMode.light;
        }),
      ),
    );
  }
}
