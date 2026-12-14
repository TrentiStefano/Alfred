import 'package:flutter/services.dart';
import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

/// Tells the Profile what a webhook Trigger is for, in the Add form.
class TriggerWebhookNote extends StatelessWidget {
  const TriggerWebhookNote({super.key});

  @override
  Widget build(BuildContext context) {
    return const Text(
      key: ValueKey<String>('trigger-webhook-note'),
      'A webhook Trigger gets its own address and a secret token. Another '
      'service, such as a Paperless workflow, calls the address with the '
      'token to run it. Only your own devices can reach it. You see the token '
      'once, right after adding the Trigger.',
    );
  }
}

/// Shows a webhook Trigger's address and token, each with a copy button. The
/// daemon never shows the token again, so the dialog says to copy it now.
Future<void> showWebhookTokenDialog(
  BuildContext context, {
  required String url,
  required String token,
  bool regenerated = false,
}) {
  return showDialog<void>(
    context: context,
    barrierDismissible: false,
    builder: (BuildContext dialog) =>
        _WebhookTokenDialog(url: url, token: token, regenerated: regenerated),
  );
}

class _WebhookTokenDialog extends StatelessWidget {
  const _WebhookTokenDialog({
    required this.url,
    required this.token,
    required this.regenerated,
  });

  final String url;
  final String token;
  final bool regenerated;

  @override
  Widget build(BuildContext context) {
    return AlertDialog(
      key: const ValueKey<String>('webhook-token-dialog'),
      title: Text(regenerated ? 'New webhook token' : 'Webhook ready'),
      content: SizedBox(
        width: 480,
        child: SingleChildScrollView(
          child: Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: <Widget>[
              const Text(
                'Copy the token now: it is shown only this once. Send it in '
                'an Authorization header as "Bearer" and the token.',
              ),
              const SizedBox(height: 12),
              _CopyField(
                fieldKey: const ValueKey<String>('webhook-url'),
                copyKey: const ValueKey<String>('webhook-copy-url'),
                label: 'Address',
                value: url,
              ),
              const SizedBox(height: 12),
              _CopyField(
                fieldKey: const ValueKey<String>('webhook-token'),
                copyKey: const ValueKey<String>('webhook-copy-token'),
                label: 'Token',
                value: token,
              ),
            ],
          ),
        ),
      ),
      actions: <Widget>[
        FilledButton(
          key: const ValueKey<String>('webhook-token-done'),
          onPressed: () => Navigator.of(context).pop(),
          child: const Text('Done'),
        ),
      ],
    );
  }
}

class _CopyField extends StatelessWidget {
  const _CopyField({
    required this.fieldKey,
    required this.copyKey,
    required this.label,
    required this.value,
  });

  final Key fieldKey;
  final Key copyKey;
  final String label;
  final String value;

  @override
  Widget build(BuildContext context) {
    final ThemeData theme = Theme.of(context);
    return Row(
      crossAxisAlignment: CrossAxisAlignment.center,
      children: <Widget>[
        Expanded(
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: <Widget>[
              Text(label, style: theme.textTheme.labelMedium),
              SelectableText(
                value,
                key: fieldKey,
                style: theme.textTheme.bodyMedium?.copyWith(
                  fontFamily: 'monospace',
                ),
              ),
            ],
          ),
        ),
        IconButton(
          key: copyKey,
          tooltip: 'Copy ${label.toLowerCase()}',
          icon: const Icon(PhosphorIconsLight.copy),
          onPressed: () async {
            await Clipboard.setData(ClipboardData(text: value));
            if (context.mounted) {
              ScaffoldMessenger.maybeOf(context)
                  ?.showSnackBar(SnackBar(content: Text('$label copied.')));
            }
          },
        ),
      ],
    );
  }
}
