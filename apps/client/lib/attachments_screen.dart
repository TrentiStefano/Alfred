import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'alfred_theme.dart';
import 'attachments.dart';
import 'ws_protocol.dart' show AttachmentKind;

const List<String> _months = <String>[
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];

String _date(DateTime when) {
  final DateTime local = when.toLocal();
  return '${local.day} ${_months[local.month - 1]} ${local.year}';
}

String _source(String? threadId) => switch (threadId) {
  null => 'No Thread',
  'main' => 'Main Thread',
  final String id => 'Thread $id',
};

/// Settings → Attachments: the Profile's photos and files with their size,
/// date and the Thread they came from, each removable for good. Attachments
/// outlive their Thread; a removed one shows "Removed" in old messages.
class AttachmentsScreen extends StatefulWidget {
  const AttachmentsScreen({
    super.key,
    required this.client,
    required this.onBack,
  });

  final AttachmentClient client;
  final VoidCallback onBack;

  @override
  State<AttachmentsScreen> createState() => _AttachmentsScreenState();
}

class _AttachmentsScreenState extends State<AttachmentsScreen> {
  List<StoredAttachment>? _items;
  String? _error;

  @override
  void initState() {
    super.initState();
    unawaited(_load());
  }

  Future<void> _load() async {
    try {
      final List<StoredAttachment> items = await widget.client.list();
      if (mounted) setState(() => _items = items);
    } on AttachmentUploadException catch (error) {
      if (mounted) setState(() => _error = error.message);
    }
  }

  Future<void> _remove(StoredAttachment item) async {
    final bool? confirmed = await showDialog<bool>(
      context: context,
      builder: (BuildContext dialog) => AlertDialog(
        title: Text('Remove ${item.ref.name}?'),
        content: const Text(
          'Its file is deleted from Alfred and no Agent can read it again. Old messages will show it as removed.',
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.of(dialog).pop(false),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.of(dialog).pop(true),
            child: const Text('Remove'),
          ),
        ],
      ),
    );
    if (confirmed != true) return;
    try {
      await widget.client.remove(item.ref.id);
      if (!mounted) return;
      setState(
        () => _items = _items
            ?.where((StoredAttachment other) => other != item)
            .toList(),
      );
    } on AttachmentUploadException catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(error.message)));
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      key: const ValueKey<String>('attachments-page'),
      appBar: AppBar(
        leading: IconButton(
          tooltip: 'Back',
          icon: const Icon(PhosphorIconsLight.arrowLeft),
          onPressed: widget.onBack,
        ),
        title: const Text('Attachments'),
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: _body(context),
        ),
      ),
    );
  }

  Widget _body(BuildContext context) {
    final List<StoredAttachment>? items = _items;
    if (items == null) {
      return _error == null
          ? const Center(child: CircularProgressIndicator())
          : Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(_error!),
                  const SizedBox(height: 12),
                  OutlinedButton(
                    onPressed: () {
                      setState(() => _error = null);
                      unawaited(_load());
                    },
                    child: const Text('Retry'),
                  ),
                ],
              ),
            );
    }
    if (items.isEmpty) {
      return const Center(child: Text('No attachments yet.'));
    }
    return ListView(
      padding: const EdgeInsets.all(16),
      children: <Widget>[
        for (final StoredAttachment item in items)
          Card(
            shape: RoundedRectangleBorder(
              borderRadius: BorderRadius.circular(AlfredRadii.card),
            ),
            child: ListTile(
              leading: Icon(
                item.ref.kind == AttachmentKind.photo
                    ? PhosphorIconsLight.image
                    : PhosphorIconsLight.file,
              ),
              title: Text(item.ref.name),
              subtitle: Text(
                '${formatAttachmentSize(item.ref.size)} · ${_date(item.createdAt)} · ${_source(item.threadId)}',
              ),
              trailing: IconButton(
                tooltip: 'Remove ${item.ref.name}',
                icon: const Icon(PhosphorIconsLight.trash),
                onPressed: () => unawaited(_remove(item)),
              ),
            ),
          ),
      ],
    );
  }
}
