import 'dart:async';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';
import 'permissions_screen.dart' show RegrantNotice;
import 'profile_client.dart';

class ShoppingListScreen extends StatefulWidget {
  const ShoppingListScreen({
    super.key,
    required this.baseUri,
    required this.token,
    this.httpClient,
    required this.onBack,
    this.onPinnedChanged,
    this.onOpenPermissions,
  });
  final Uri baseUri;
  final String token;
  final http.Client? httpClient;
  final VoidCallback onBack;
  final ValueChanged<bool>? onPinnedChanged;

  /// Opens the Permissions page, where Shopping List Approvals are set.
  final VoidCallback? onOpenPermissions;

  @override
  State<ShoppingListScreen> createState() => _ShoppingListScreenState();
}

class _ShoppingListScreenState extends State<ShoppingListScreen> {
  late final http.Client _client = widget.httpClient ?? http.Client();
  late final ProfileClient _profileClient = ProfileClient(
    widget.baseUri,
    _client,
  );
  Timer? _refreshTimer;
  List<Map<String, Object?>> _items = <Map<String, Object?>>[];
  List<Map<String, Object?>> _lists = <Map<String, Object?>>[];
  String? _activeListId;
  final TextEditingController _item = TextEditingController();
  String? _error;
  String _access = 'none';
  bool _pinned = false;
  bool _pinSuggested = false;
  bool _regrantNotice = false;
  List<Map<String, Object?>> _operations = <Map<String, Object?>>[];
  bool _busy = false;
  int _requestVersion = 0;

  @override
  void initState() {
    super.initState();
    unawaited(_refresh());
    _refreshTimer = Timer.periodic(
      const Duration(seconds: 2),
      (_) => unawaited(_refresh()),
    );
  }

  @override
  void dispose() {
    _refreshTimer?.cancel();
    _item.dispose();
    if (widget.httpClient == null) _client.close();
    super.dispose();
  }

  Future<void> _refresh() async {
    final int version = ++_requestVersion;
    try {
      final Map<String, Object?> data = await _profileClient.shoppingList(
        widget.token,
      );
      if (!mounted || version != _requestVersion) {
        return;
      }
      final bool pinned = data['pinned'] as bool;
      List<Map<String, Object?>> operations = <Map<String, Object?>>[];
      try {
        operations = await _profileClient.shoppingListOperations(widget.token);
      } catch (_) {
        operations = <Map<String, Object?>>[];
      }
      if (!mounted || version != _requestVersion) return;
      setState(() {
        _error = null;
        _access = data['access'] as String;
        _pinned = pinned;
        _pinSuggested = data['pinSuggested'] as bool? ?? false;
        _regrantNotice = data['regrantNotice'] as bool? ?? false;
        _operations = operations;
        _lists =
            (data['lists'] as List<Object?>? ??
                    <Object?>[
                      <String, Object?>{
                        'id': 'shared',
                        'name': 'Shared list',
                        'kind': 'shared',
                      },
                    ])
                .cast<Map<String, Object?>>();
        _activeListId = data['activeListId'] as String? ?? 'shared';
        _items = (data['items'] as List<Object?>).cast<Map<String, Object?>>();
      });
      widget.onPinnedChanged?.call(pinned);
    } on ProfileRequestFailure catch (failure) {
      if (mounted) {
        setState(() {
          _error = failure.status == 403
              ? 'You do not have access to the shared Shopping List.'
              : failure.status == 404
              ? 'The Shopping List Module is disabled.'
              : 'Could not load the Shopping List.';
          _items = <Map<String, Object?>>[];
        });
      }
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not connect to the Shopping List.');
      }
    }
  }

  Future<void> _dismissRegrantNotice() async {
    setState(() => _regrantNotice = false);
    try {
      await _profileClient.dismissRegrantNotice(widget.token);
    } catch (_) {
      // Shown again on the next refresh, where it can be dismissed once more.
    }
  }

  Future<void> _change(Map<String, Object?> change) async {
    if (_busy) {
      return;
    }
    ++_requestVersion;
    setState(() => _busy = true);
    try {
      await _profileClient.updateShoppingList(widget.token, change);
      await _refresh();
    } on ProfileRequestFailure {
      if (mounted) {
        setState(() => _error = 'The Shopping List change was rejected.');
      }
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not save the Shopping List change.');
      }
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  Future<void> _showApprovals() {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return showDialog<void>(
      context: context,
      builder: (BuildContext dialogContext) => AlertDialog(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.dialog),
        ),
        title: const Text('Shopping List Approvals'),
        content: SizedBox(
          width: 420,
          child: _operations.isEmpty
              ? const Text('No pending Approvals.')
              : ListView(
                  shrinkWrap: true,
                  children: _operations.map((Map<String, Object?> operation) {
                    final List<Object?>? items =
                        operation['items'] as List<Object?>?;
                    final String label = items == null
                        ? 'A Profile requested review of a Shopping List change.'
                        : 'Add ${items.join(', ')} to ${operation['listId'] == 'shared' ? 'Shared list' : 'your private list'}?';
                    return Padding(
                      padding: const EdgeInsets.only(bottom: 8),
                      child: Material(
                        color: colors.surfaceContainerLow,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(
                            AlfredRadii.innerBlock,
                          ),
                          side: BorderSide(color: colors.outlineVariant),
                        ),
                        child: ListTile(
                          shape: RoundedRectangleBorder(
                            borderRadius: BorderRadius.circular(
                              AlfredRadii.innerBlock,
                            ),
                          ),
                          title: Text(label),
                          subtitle: operation['requiresOwnerReview'] == true
                              ? const Text(
                                  'Owner Approval required; private list details are hidden.',
                                )
                              : null,
                          trailing: Wrap(
                            children: <Widget>[
                              IconButton(
                                tooltip: 'Approve',
                                icon: const Icon(Icons.check),
                                onPressed: () => unawaited(
                                  _resolveOperation(
                                    dialogContext,
                                    operation,
                                    'approve',
                                  ),
                                ),
                              ),
                              IconButton(
                                tooltip:
                                    operation['requiresOwnerReview'] == true
                                    ? 'Deny'
                                    : 'Cancel',
                                icon: const Icon(Icons.close),
                                onPressed: () => unawaited(
                                  _resolveOperation(
                                    dialogContext,
                                    operation,
                                    operation['requiresOwnerReview'] == true
                                        ? 'deny'
                                        : 'cancel',
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                      ),
                    );
                  }).toList(),
                ),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.pop(dialogContext),
            child: const Text('Close'),
          ),
        ],
      ),
    );
  }

  Future<void> _resolveOperation(
    BuildContext dialogContext,
    Map<String, Object?> operation,
    String decision,
  ) async {
    try {
      await _profileClient.decideShoppingListOperation(
        widget.token,
        operation['id']! as String,
        decision,
      );
      if (mounted) await _refresh();
      if (dialogContext.mounted) {
        Navigator.pop(dialogContext);
      }
    } catch (failure) {
      if (mounted) {
        setState(
          () => _error =
              failure is ProfileRequestFailure &&
                  failure.code == 'approval_password_required'
              ? 'This batch is destructive for you. Approve it in the Approvals inbox, where Alfred asks for your password.'
              : 'Approval could not be resolved. Access or policy may have changed.',
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final bool showControls =
        _error == null && (_access == 'edit' || _lists.isNotEmpty);
    return Scaffold(
      appBar: AppBar(
        title: const Text('Shopping List'),
        leading: IconButton(
          tooltip: 'Back to Thread',
          icon: const Icon(Icons.arrow_back),
          onPressed: widget.onBack,
        ),
        actions: <Widget>[
          IconButton(
            tooltip: 'Shopping List Approvals',
            icon: const Icon(Icons.fact_check_outlined),
            onPressed: _error == null
                ? () => unawaited(_showApprovals())
                : null,
          ),
          IconButton(
            tooltip: 'Create private list',
            icon: const Icon(Icons.playlist_add),
            onPressed: _error == null ? _createList : null,
          ),
          IconButton(
            tooltip: _pinned
                ? 'Unpin Shopping List Page'
                : 'Pin Shopping List Page',
            icon: Icon(_pinned ? Icons.push_pin : Icons.push_pin_outlined),
            onPressed: _error == null
                ? () => _change(<String, Object?>{'pinned': !_pinned})
                : null,
          ),
        ],
      ),
      body: SafeArea(
        child: Center(
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 720),
            child: Padding(
              padding: const EdgeInsets.all(16),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: <Widget>[
                  if (_error case final String error)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: Card(
                        margin: EdgeInsets.zero,
                        shape: RoundedRectangleBorder(
                          borderRadius: BorderRadius.circular(AlfredRadii.card),
                          side: BorderSide(color: colors.error),
                        ),
                        child: Padding(
                          padding: const EdgeInsets.all(16),
                          child: Text(
                            error,
                            key: const ValueKey<String>('shopping-list-error'),
                            style: TextStyle(color: colors.error),
                          ),
                        ),
                      ),
                    ),
                  if (_pinSuggested && _error == null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                        child: MaterialBanner(
                          content: const Text(
                            'Your Agent suggests pinning the Shopping List Page.',
                          ),
                          actions: <Widget>[
                            TextButton(
                              onPressed: () =>
                                  _change(<String, Object?>{'pinned': true}),
                              child: const Text('Pin Page'),
                            ),
                            TextButton(
                              onPressed: () => _change(<String, Object?>{
                                'dismissPinSuggestion': true,
                              }),
                              child: const Text('Dismiss'),
                            ),
                          ],
                        ),
                      ),
                    ),
                  if (_regrantNotice && _error == null)
                    Padding(
                      padding: const EdgeInsets.only(bottom: 12),
                      child: ClipRRect(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                        child: RegrantNotice(
                          onOpenPermissions: widget.onOpenPermissions,
                          onDismiss: () => unawaited(_dismissRegrantNotice()),
                        ),
                      ),
                    ),
                  if (showControls)
                    Card(
                      margin: const EdgeInsets.only(bottom: 12),
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(AlfredRadii.card),
                        side: BorderSide(color: colors.outlineVariant),
                      ),
                      child: Padding(
                        padding: const EdgeInsets.all(12),
                        child: Column(
                          children: <Widget>[
                            if (_lists.isNotEmpty)
                              Container(
                                padding: const EdgeInsets.symmetric(
                                  horizontal: 12,
                                  vertical: 4,
                                ),
                                decoration: BoxDecoration(
                                  color: colors.surfaceContainerLow,
                                  borderRadius: BorderRadius.circular(
                                    AlfredRadii.innerBlock,
                                  ),
                                ),
                                child: Row(
                                  children: <Widget>[
                                    const Text('Active list'),
                                    const SizedBox(width: 12),
                                    Expanded(
                                      child: DropdownButton<String>(
                                        isExpanded: true,
                                        underline: const SizedBox.shrink(),
                                        borderRadius: BorderRadius.circular(
                                          AlfredRadii.control,
                                        ),
                                        value: _activeListId,
                                        items: _lists
                                            .map(
                                              (Map<String, Object?> list) =>
                                                  DropdownMenuItem<String>(
                                                    value:
                                                        list['id']! as String,
                                                    child: Text(
                                                      list['name']! as String,
                                                    ),
                                                  ),
                                            )
                                            .toList(),
                                        onChanged: _busy
                                            ? null
                                            : (String? listId) {
                                                if (listId != null) {
                                                  unawaited(
                                                    _change(<String, Object?>{
                                                      'action': 'select_list',
                                                      'listId': listId,
                                                    }),
                                                  );
                                                }
                                              },
                                      ),
                                    ),
                                  ],
                                ),
                              ),
                            if (_lists.isNotEmpty && _access == 'edit')
                              const SizedBox(height: 10),
                            if (_access == 'edit')
                              Row(
                                children: <Widget>[
                                  Expanded(
                                    child: TextField(
                                      controller: _item,
                                      decoration: const InputDecoration(
                                        labelText: 'Add an item',
                                      ),
                                      onSubmitted: (_) => _add(),
                                    ),
                                  ),
                                  const SizedBox(width: 8),
                                  IconButton(
                                    tooltip: 'Add item',
                                    icon: const Icon(Icons.add),
                                    onPressed: _busy ? null : _add,
                                  ),
                                ],
                              ),
                          ],
                        ),
                      ),
                    ),
                  Expanded(
                    child: _items.isEmpty
                        ? const SizedBox.shrink()
                        : Card(
                            margin: EdgeInsets.zero,
                            shape: RoundedRectangleBorder(
                              borderRadius: BorderRadius.circular(
                                AlfredRadii.card,
                              ),
                              side: BorderSide(color: colors.outlineVariant),
                            ),
                            child: ListView.separated(
                              padding: const EdgeInsets.all(8),
                              itemCount: _items.length,
                              separatorBuilder: (BuildContext _, int _) =>
                                  const SizedBox(height: 6),
                              itemBuilder: (BuildContext context, int index) {
                                final Map<String, Object?> item = _items[index];
                                return Material(
                                  color: colors.surfaceContainerLow,
                                  shape: RoundedRectangleBorder(
                                    borderRadius: BorderRadius.circular(
                                      AlfredRadii.innerBlock,
                                    ),
                                  ),
                                  child: ListTile(
                                    shape: RoundedRectangleBorder(
                                      borderRadius: BorderRadius.circular(
                                        AlfredRadii.innerBlock,
                                      ),
                                    ),
                                    title: Text(item['text'] as String),
                                    leading: Checkbox(
                                      value: item['checked'] as bool,
                                      onChanged:
                                          _access == 'edit' && _error == null
                                          ? (bool? value) =>
                                                _change(<String, Object?>{
                                                  'action': 'check',
                                                  'id': item['id'],
                                                  'checked': value ?? false,
                                                  'listId': _activeListId,
                                                })
                                          : null,
                                    ),
                                    onTap: _access == 'edit' && _error == null
                                        ? () => _edit(item)
                                        : null,
                                    trailing:
                                        _access == 'edit' && _error == null
                                        ? IconButton(
                                            tooltip: 'Remove ${item['text']}',
                                            icon: const Icon(
                                              Icons.delete_outline,
                                            ),
                                            onPressed: _busy
                                                ? null
                                                : () =>
                                                      _change(<String, Object?>{
                                                        'action': 'remove',
                                                        'id': item['id'],
                                                        'listId': _activeListId,
                                                      }),
                                          )
                                        : null,
                                  ),
                                );
                              },
                            ),
                          ),
                  ),
                ],
              ),
            ),
          ),
        ),
      ),
    );
  }

  void _add() {
    final String text = _item.text.trim();
    if (text.isEmpty) return;
    _item.clear();
    unawaited(
      _change(<String, Object?>{
        'action': 'add',
        'text': text,
        'listId': _activeListId,
      }),
    );
  }

  Future<void> _createList() async {
    String name = '';
    final String? result = await showDialog<String>(
      context: context,
      builder: (BuildContext context) => AlertDialog(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.dialog),
        ),
        title: const Text('Create private list'),
        content: SizedBox(
          width: 400,
          child: TextField(
            autofocus: true,
            decoration: const InputDecoration(labelText: 'List name'),
            onChanged: (String value) => name = value,
          ),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, name.trim()),
            child: const Text('Create'),
          ),
        ],
      ),
    );
    if (result != null && result.trim().isNotEmpty) {
      await _change(<String, Object?>{
        'action': 'create_list',
        'name': result.trim(),
      });
    }
  }

  Future<void> _edit(Map<String, Object?> item) async {
    final String? listId = _activeListId;
    String editedText = item['text']! as String;
    final String? result = await showDialog<String>(
      context: context,
      builder: (BuildContext context) => AlertDialog(
        shape: RoundedRectangleBorder(
          borderRadius: BorderRadius.circular(AlfredRadii.dialog),
        ),
        title: const Text('Edit item'),
        content: SizedBox(
          width: 400,
          child: TextFormField(
            initialValue: editedText,
            autofocus: true,
            decoration: const InputDecoration(labelText: 'Item'),
            onChanged: (String value) => editedText = value,
          ),
        ),
        actions: <Widget>[
          TextButton(
            onPressed: () => Navigator.pop(context),
            child: const Text('Cancel'),
          ),
          FilledButton(
            onPressed: () => Navigator.pop(context, editedText.trim()),
            child: const Text('Save'),
          ),
        ],
      ),
    );
    if (result != null && result.isNotEmpty) {
      await _change(<String, Object?>{
        'action': 'edit',
        'id': item['id'],
        'text': result,
        'listId': listId,
      });
    }
  }
}
