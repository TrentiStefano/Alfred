import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:material_ui/material_ui.dart';

import 'profile_client.dart';
import 'voice_audio.dart';
import 'voice_input.dart';

String _capabilityTitle(String capability) => switch (capability) {
  'fullDuplex' => 'Full-duplex audio',
  'bargeIn' => 'Barge-in interruption',
  'partialTranscripts' => 'Live partial captions',
  'playbackAlignment' => 'Playback alignment',
  'contextRefresh' => 'Mid-call context refresh',
  'verbatimDelivery' => 'Verbatim spoken wording',
  _ => capability,
};

/// Owner controls in Settings for inspecting, testing, switching, and rolling back
/// the host's local voice engines without revealing endpoints or secrets.
class VoiceProviderSettingsSection extends StatefulWidget {
  const VoiceProviderSettingsSection({
    super.key,
    required this.profiles,
    required this.token,
    this.language = VoiceLanguage.automatic,
    this.playAudio,
  });

  final ProfileClient profiles;
  final String token;
  final VoiceLanguage language;
  final Future<void> Function(Uint8List wav)? playAudio;

  @override
  State<VoiceProviderSettingsSection> createState() =>
      _VoiceProviderSettingsSectionState();
}

class _VoiceProviderSettingsSectionState
    extends State<VoiceProviderSettingsSection> {
  VoiceProvidersState? _state;
  VoiceProviderTestResult? _testResult;
  String? _error;
  bool _loading = true;
  bool _busy = false;
  VoiceAudio? _audio;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  @override
  void dispose() {
    _audio?.dispose();
    super.dispose();
  }

  Future<void> _playWav(Uint8List wav) async {
    final Future<void> Function(Uint8List)? override = widget.playAudio;
    if (override != null) {
      await override(wav);
      return;
    }
    _audio ??= createVoiceAudio();
    await _audio?.play(wav);
  }

  Future<void> _load() async {
    setState(() {
      _loading = true;
      _error = null;
    });
    try {
      final VoiceProvidersState next = await widget.profiles.loadVoiceProviders(
        widget.token,
      );
      if (!mounted) return;
      setState(() {
        _state = next;
        _loading = false;
      });
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.status == 403
            ? 'Only the Owner can manage host voice engines.'
            : 'Could not load voice engines.';
        _loading = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Could not reach the daemon for voice engines.';
        _loading = false;
      });
    }
  }

  Future<void> _select(String providerId) async {
    setState(() {
      _busy = true;
      _error = null;
      _testResult = null;
    });
    try {
      final VoiceProvidersState next = await widget.profiles
          .selectVoiceProvider(widget.token, providerId);
      if (!mounted) return;
      setState(() {
        _state = next;
        _busy = false;
      });
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      setState(() {
        _error = error.status == 403
            ? 'Only the Owner can change host voice engines.'
            : 'Could not switch the voice engine.';
        _busy = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Could not update the voice engine selection.';
        _busy = false;
      });
    }
  }

  Future<void> _rollback() async {
    setState(() {
      _busy = true;
      _error = null;
      _testResult = null;
    });
    try {
      final VoiceProvidersState next = await widget.profiles
          .rollbackVoiceProvider(widget.token);
      if (!mounted) return;
      setState(() {
        _state = next;
        _busy = false;
      });
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Could not roll back to the previous voice engine.';
        _busy = false;
      });
    }
  }

  Future<void> _runTestExchange(String? providerId) async {
    setState(() {
      _busy = true;
      _error = null;
    });
    try {
      final VoiceProviderTestResult result = await widget.profiles
          .testVoiceProvider(
            widget.token,
            providerId: providerId,
            language: widget.language.code,
          );
      if (!mounted) return;
      setState(() {
        _testResult = result;
        _busy = false;
      });
      final String? audio = result.audioBase64;
      if (result.ok && audio != null && audio.isNotEmpty) {
        await _playWav(base64Decode(audio));
      }
    } catch (_) {
      if (!mounted) return;
      setState(() {
        _error = 'Voice engine test exchange could not finish.';
        _busy = false;
      });
    }
  }

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final VoiceProvidersState? state = _state;
    final VoiceProviderPublic? selected = state?.providers
        .where((VoiceProviderPublic p) => p.id == state.selectedProviderId)
        .firstOrNull;
    final String? fallbackId =
        _testResult?.fallbackProviderId ?? state?.fallbackProviderId;
    final bool offerFallback =
        fallbackId != null &&
        fallbackId != state?.selectedProviderId &&
        ((selected != null && !selected.available) ||
            (_testResult != null &&
                !_testResult!.ok &&
                _testResult!.fallbackAvailable));

    return Card(
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Text('Voice engine', style: theme.textTheme.titleLarge),
            const SizedBox(height: 8),
            Text(
              'Choose which local voice engine the host uses for the next Voice mode call.',
              style: theme.textTheme.bodyMedium,
            ),
            if (_loading && state == null) ...<Widget>[
              const SizedBox(height: 16),
              const LinearProgressIndicator(),
            ],
            if (_error case final String error) ...<Widget>[
              const SizedBox(height: 12),
              Text(error, style: TextStyle(color: colors.error)),
              TextButton(
                onPressed: _loading || _busy ? null : () => unawaited(_load()),
                child: const Text('Retry'),
              ),
            ],
            if (state != null) ...<Widget>[
              if (!state.canManage) ...<Widget>[
                const SizedBox(height: 12),
                Text(
                  'Host voice engines are configured by the Owner. Your Dictation draft and Agent selection stay independent.',
                  style: theme.textTheme.bodySmall,
                ),
              ],
              if (!state.selectionAppliesImmediately &&
                  state.activeSessionProviderId != null) ...<Widget>[
                const SizedBox(height: 12),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: colors.secondaryContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text(
                    'A call is active on ${state.activeSessionProviderId}; changes take effect on the next call.',
                    style: TextStyle(color: colors.onSecondaryContainer),
                  ),
                ),
              ],
              if (state.providers.isEmpty) ...<Widget>[
                const SizedBox(height: 12),
                Text(
                  'No local voice engines are configured on the daemon host.',
                  style: theme.textTheme.bodyMedium?.copyWith(
                    color: colors.onSurfaceVariant,
                  ),
                ),
              ] else ...<Widget>[
                const SizedBox(height: 12),
                RadioGroup<String>(
                  groupValue: state.selectedProviderId,
                  onChanged: !state.canManage || _busy
                      ? (_) {}
                      : (String? value) {
                          if (value != null) unawaited(_select(value));
                        },
                  child: Column(
                    children: <Widget>[
                      for (final VoiceProviderPublic provider
                          in state.providers)
                        _ProviderOptionTile(
                          provider: provider,
                          selected: provider.id == state.selectedProviderId,
                          canManage: state.canManage && !_busy,
                        ),
                    ],
                  ),
                ),
              ],
              if (selected != null &&
                  selected
                      .capabilities
                      .unsupportedNotes
                      .isNotEmpty) ...<Widget>[
                const SizedBox(height: 8),
                Text(
                  'Capabilities & limitations',
                  style: theme.textTheme.titleSmall,
                ),
                const SizedBox(height: 6),
                for (final VoiceProviderCapabilityNote note
                    in selected.capabilities.unsupportedNotes)
                  Padding(
                    padding: const EdgeInsets.only(bottom: 4),
                    child: Text(
                      '${_capabilityTitle(note.capability)}: ${note.explanation}',
                      style: theme.textTheme.bodySmall?.copyWith(
                        color: colors.onSurfaceVariant,
                      ),
                    ),
                  ),
              ],
              if (_testResult
                  case final VoiceProviderTestResult result) ...<Widget>[
                const SizedBox(height: 12),
                Container(
                  width: double.infinity,
                  padding: const EdgeInsets.all(12),
                  decoration: BoxDecoration(
                    color: result.ok
                        ? colors.surfaceContainerHighest
                        : colors.errorContainer,
                    borderRadius: BorderRadius.circular(12),
                  ),
                  child: Text(
                    result.ok
                        ? '${result.label} answered in ${result.latencyMs} ms: "${result.replyText}"'
                        : '${result.label} test failed: ${result.error ?? "Engine unavailable."}',
                    style: TextStyle(
                      color: result.ok
                          ? colors.onSurface
                          : colors.onErrorContainer,
                    ),
                  ),
                ),
              ],
              if (state.canManage) ...<Widget>[
                const SizedBox(height: 12),
                Wrap(
                  spacing: 8,
                  runSpacing: 8,
                  children: <Widget>[
                    FilledButton.tonal(
                      onPressed: _busy || state.selectedProviderId == null
                          ? null
                          : () => unawaited(
                              _runTestExchange(state.selectedProviderId),
                            ),
                      child: const Text('Test exchange'),
                    ),
                    if (state.previousProviderId != null)
                      OutlinedButton(
                        onPressed: _busy ? null : () => unawaited(_rollback()),
                        child: const Text('Roll back'),
                      ),
                    if (offerFallback)
                      OutlinedButton(
                        onPressed: _busy
                            ? null
                            : () => unawaited(_select(fallbackId)),
                        child: const Text('Use fallback engine'),
                      ),
                    TextButton(
                      onPressed: _busy || _loading
                          ? null
                          : () => unawaited(_load()),
                      child: const Text('Refresh'),
                    ),
                  ],
                ),
              ],
            ],
          ],
        ),
      ),
    );
  }
}

class _ProviderOptionTile extends StatelessWidget {
  const _ProviderOptionTile({
    required this.provider,
    required this.selected,
    required this.canManage,
  });

  final VoiceProviderPublic provider;
  final bool selected;
  final bool canManage;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    final ColorScheme colors = theme.colorScheme;
    final List<String> details = <String>[
      if (provider.model != null) provider.model!,
      if (provider.voice != null) 'voice ${provider.voice}',
      '${provider.capabilities.sampleRateHz ~/ 1000} kHz PCM16',
      if (provider.active) 'active',
      if (provider.selectedForNextCall && !provider.active) 'next call',
      if (provider.isFallback) 'fallback',
      if (!provider.configured) 'unset',
      if (provider.configured && !provider.available) 'unavailable',
    ];
    return RadioListTile<String>(
      value: provider.id,
      enabled: canManage,
      contentPadding: EdgeInsets.zero,
      title: Text(provider.label),
      subtitle: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: <Widget>[
          Text(details.join(' · ')),
          if (provider.availabilityReason != null)
            Text(
              provider.availabilityReason!,
              style: theme.textTheme.bodySmall?.copyWith(color: colors.error),
            ),
        ],
      ),
      selected: selected,
    );
  }
}
