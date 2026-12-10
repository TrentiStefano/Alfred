import 'dart:async';

import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';
import 'profile_client.dart';
import 'voice_input.dart';

typedef DictationStorage = ({ProfileSessionStorage storage, String key});

class DictationSettings extends ChangeNotifier {
  DictationSettings(this._storage);

  static String _languageKey(String key) => '$key-language';

  final DictationStorage? _storage;
  bool autoSend = false;
  VoiceLanguage language = VoiceLanguage.automatic;
  bool busy = true;
  String? error;
  bool _disposed = false;

  Future<void> load() async {
    try {
      final DictationStorage? store = _storage;
      autoSend = store != null && await store.storage.read(store.key) == 'true';
      language = VoiceLanguage.fromCode(
        store == null
            ? null
            : await store.storage.read(_languageKey(store.key)),
      );
    } on Exception {
      error = 'Could not load the dictation setting.';
    } finally {
      busy = false;
      if (!_disposed) notifyListeners();
    }
  }

  Future<void> setAutoSend(bool enabled) => _saveSetting(
    (DictationStorage store) =>
        store.storage.write(store.key, enabled ? 'true' : null),
    () => autoSend = enabled,
  );

  Future<void> setLanguage(VoiceLanguage value) => _saveSetting(
    (DictationStorage store) => store.storage.write(
      _languageKey(store.key),
      value == VoiceLanguage.automatic ? null : value.code,
    ),
    () => language = value,
  );

  Future<void> _saveSetting(
    Future<void> Function(DictationStorage store) persist,
    void Function() apply,
  ) async {
    if (busy) return;
    busy = true;
    error = null;
    notifyListeners();
    try {
      final DictationStorage? store = _storage;
      if (store != null) await persist(store);
      apply();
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
    builder: (BuildContext context, Widget? child) => Column(
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        SwitchListTile(
          title: const Text('Send dictation automatically'),
          subtitle: Text(
            settings.error ??
                'Send the dictated text when you finish recording.',
          ),
          value: settings.autoSend,
          onChanged: settings.busy
              ? null
              : (bool enabled) => unawaited(settings.setAutoSend(enabled)),
        ),
        ListTile(
          title: const Text('Dictation language'),
          subtitle: const Text('Used for Dictation and Voice mode.'),
          trailing: DropdownButton<VoiceLanguage>(
            underline: const SizedBox.shrink(),
            borderRadius: BorderRadius.circular(AlfredRadii.control),
            value: settings.language,
            items: VoiceLanguage.values
                .map(
                  (VoiceLanguage language) => DropdownMenuItem<VoiceLanguage>(
                    value: language,
                    child: Text(language.label),
                  ),
                )
                .toList(),
            onChanged: settings.busy
                ? null
                : (VoiceLanguage? language) {
                    if (language != null) {
                      unawaited(settings.setLanguage(language));
                    }
                  },
          ),
        ),
      ],
    ),
  );
}
