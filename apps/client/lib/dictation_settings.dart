import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'profile_client.dart';

typedef DictationStorage = ({ProfileSessionStorage storage, String key});

class DictationSettings extends ChangeNotifier {
  DictationSettings(this._storage);

  final DictationStorage? _storage;
  bool autoSend = false;
  bool busy = true;
  String? error;
  bool _disposed = false;

  Future<void> load() async {
    try {
      final DictationStorage? store = _storage;
      autoSend = store != null && await store.storage.read(store.key) == 'true';
    } on Exception {
      error = 'Could not load the dictation setting.';
    } finally {
      busy = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> setAutoSend(bool enabled) async {
    if (busy) return;
    busy = true;
    error = null;
    notifyListeners();
    try {
      final DictationStorage? store = _storage;
      if (store != null) {
        await store.storage.write(store.key, enabled ? 'true' : null);
      }
      autoSend = enabled;
    } on Exception {
      error = 'Could not save the dictation setting.';
    } finally {
      busy = false;
      if (!_disposed) notifyListeners();
    }
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

class DictationSettingsTile extends StatelessWidget {
  const DictationSettingsTile({super.key, required this.settings});

  final DictationSettings settings;

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: settings,
    builder: (BuildContext context, Widget? child) => SwitchListTile(
      title: const Text('Send dictation automatically'),
      subtitle: Text(
        settings.error ?? 'Send the dictated text when you finish recording.',
      ),
      value: settings.autoSend,
      onChanged: settings.busy
          ? null
          : (bool enabled) => unawaited(settings.setAutoSend(enabled)),
    ),
  );
}
