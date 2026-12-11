import 'package:material_ui/material_ui.dart';

/// The form's choice for a "New Attachment" Trigger: which new Attachments
/// start a run (any, only photos, or only PDFs).
class TriggerAttachmentFilterField extends StatelessWidget {
  const TriggerAttachmentFilterField({
    super.key,
    required this.filter,
    required this.onChanged,
    this.enabled = true,
  });

  /// `any`, `photos` or `pdfs`.
  final String filter;
  final ValueChanged<String> onChanged;

  /// An existing Trigger keeps its filter.
  final bool enabled;

  @override
  Widget build(BuildContext context) {
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: <Widget>[
        const Text(
          'Runs when you add an Attachment. The Attachment comes with the run.',
        ),
        const SizedBox(height: 8),
        DropdownButtonFormField<String>(
          key: const ValueKey<String>('trigger-attachment-type'),
          initialValue: filter,
          isExpanded: true,
          decoration: const InputDecoration(labelText: 'Type'),
          items: const <DropdownMenuItem<String>>[
            DropdownMenuItem<String>(value: 'any', child: Text('Any')),
            DropdownMenuItem<String>(value: 'photos', child: Text('Photos')),
            DropdownMenuItem<String>(value: 'pdfs', child: Text('PDFs')),
          ],
          onChanged: enabled
              ? (String? value) {
                  if (value != null) onChanged(value);
                }
              : null,
        ),
      ],
    );
  }
}
