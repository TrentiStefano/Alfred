import 'dart:async';
import 'dart:convert';

import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'profile_client.dart';

class ShoppingListScreen extends StatefulWidget {
  const ShoppingListScreen({
    super.key,
    required this.baseUri,
    required this.token,
    this.httpClient,
    required this.onBack,
    this.onPinnedChanged,
  });
  final Uri baseUri;
  final String token;
  final http.Client? httpClient;
  final VoidCallback onBack;
  final ValueChanged<bool>? onPinnedChanged;

  @override
  State<ShoppingListScreen> createState() => _ShoppingListScreenState();
}

class _ShoppingListScreenState extends State<ShoppingListScreen> {
  late final http.Client _client = widget.httpClient ?? http.Client();
  Timer? _refreshTimer;
  List<Map<String, Object?>> _items = <Map<String, Object?>>[];
  List<Map<String, Object?>> _lists = <Map<String, Object?>>[];
  String? _activeListId;
  final TextEditingController _item = TextEditingController();
  String? _error;
  String _access = 'none';
  bool _pinned = false;
  bool _pinSuggested = false;
  bool _standingApprovalAvailable = false;
  bool _standingApproval = false;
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
      final http.Response response = await _client.get(
        widget.baseUri.resolve('/auth/shopping-list'),
        headers: <String, String>{'authorization': 'Bearer ${widget.token}'},
      );
      if (!mounted || version != _requestVersion) {
        return;
      }
      if (response.statusCode != 200) {
        setState(() {
          _error = response.statusCode == 403
              ? 'You do not have access to the shared Shopping List.'
              : response.statusCode == 404
              ? 'The Shopping List Module is disabled.'
              : 'Could not load the Shopping List.';
          _items = <Map<String, Object?>>[];
        });
        return;
      }
      final Map<String, Object?> data =
          jsonDecode(response.body) as Map<String, Object?>;
      final bool pinned = data['pinned'] as bool;
      List<Map<String, Object?>> operations = <Map<String, Object?>>[];
      try {
        operations = await ProfileClient(
          widget.baseUri,
          _client,
        ).shoppingListOperations(widget.token);
      } catch (_) {
        operations = <Map<String, Object?>>[];
      }
      if (!mounted || version != _requestVersion) return;
      setState(() {
        _error = null;
        _access = data['access'] as String;
        _pinned = pinned;
        _pinSuggested = data['pinSuggested'] as bool? ?? false;
        _standingApprovalAvailable =
            data['standingApprovalAvailable'] as bool? ?? false;
        _standingApproval = data['standingApproval'] as bool? ?? false;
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
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not connect to the Shopping List.');
      }
    }
  }

  Future<void> _change(Map<String, Object?> change) async {
    if (_busy) {
      return;
    }
    ++_requestVersion;
    setState(() => _busy = true);
    try {
      final http.Response response = await _client.post(
        widget.baseUri.resolve('/auth/shopping-list'),
        headers: <String, String>{
          'authorization': 'Bearer ${widget.token}',
          'content-type': 'application/json',
        },
        body: jsonEncode(change),
      );
      if (response.statusCode == 200) {
        await _refresh();
      } else if (mounted) {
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

  Future<void> _setStandingApproval(bool granted) async {
    final String? listId = _activeListId;
    if (listId == null) return;
    try {
      final bool saved = await ProfileClient(
        widget.baseUri,
        _client,
      ).setShoppingListStandingApproval(widget.token, listId, granted);
      if (mounted) setState(() => _standingApproval = saved);
    } catch (_) {
      if (mounted) {
        setState(() => _error = 'Could not update Standing Approval.');
      }
    }
  }

  Future<void> _showApprovals() => showDialog<void>(
    context: context,
    builder: (BuildContext dialogContext) => AlertDialog(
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
                  return ListTile(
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
                          tooltip: operation['requiresOwnerReview'] == true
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

  Future<void> _resolveOperation(
    BuildContext dialogContext,
    Map<String, Object?> operation,
    String decision,
  ) async {
    try {
      await ProfileClient(widget.baseUri, _client).decideShoppingListOperation(
        widget.token,
        operation['id']! as String,
        decision,
      );
      if (mounted) await _refresh();
      if (dialogContext.mounted) {
        Navigator.pop(dialogContext);
      }
    } catch (_) {
      if (mounted) {
        setState(
          () => _error = 'Approval could not be resolved. Access or policy may have changed.',
        );
      }
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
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
          onPressed: _error == null ? () => unawaited(_showApprovals()) : null,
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
      child: Column(
        children: <Widget>[
          if (_error case final String error)
            Padding(
              padding: const EdgeInsets.all(20),
              child: Text(
                error,
                key: const ValueKey<String>('shopping-list-error'),
              ),
            ),
          if (_pinSuggested && _error == null)
            MaterialBanner(
              content: const Text(
                'Your Agent suggests pinning the Shopping List Page.',
              ),
              actions: <Widget>[
                TextButton(
                  onPressed: () => _change(<String, Object?>{'pinned': true}),
                  child: const Text('Pin Page'),
                ),
                TextButton(
                  onPressed: () =>
                      _change(<String, Object?>{'dismissPinSuggestion': true}),
                  child: const Text('Dismiss'),
                ),
              ],
            ),
          if (_standingApprovalAvailable && _error == null)
            SwitchListTile(
              title: const Text('Standing Approval for Agent additions'),
              subtitle: const Text(
                'Allow your Agent to add batches to this list.',
              ),
              value: _standingApproval,
              onChanged: _busy ? null : _setStandingApproval,
            ),
          if (_access == 'edit' && _error == null)
            Padding(
              padding: const EdgeInsets.all(12),
              child: Row(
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
                  IconButton(
                    tooltip: 'Add item',
                    icon: const Icon(Icons.add),
                    onPressed: _busy ? null : _add,
                  ),
                ],
              ),
            ),
          if (_error == null && _lists.isNotEmpty)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 8),
              child: Row(
                children: <Widget>[
                  const Text('Active list'),
                  const SizedBox(width: 12),
                  Expanded(
                    child: DropdownButton<String>(
                      isExpanded: true,
                      value: _activeListId,
                      items: _lists
                          .map(
                            (Map<String, Object?> list) =>
                                DropdownMenuItem<String>(
                                  value: list['id']! as String,
                                  child: Text(list['name']! as String),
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
          Expanded(
            child: ListView(
              children: _items
                  .map(
                    (Map<String, Object?> item) => ListTile(
                      title: Text(item['text'] as String),
                      leading: Checkbox(
                        value: item['checked'] as bool,
                        onChanged: _access == 'edit' && _error == null
                            ? (bool? value) => _change(<String, Object?>{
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
                      trailing: _access == 'edit' && _error == null
                          ? IconButton(
                              tooltip: 'Remove ${item['text']}',
                              icon: const Icon(Icons.delete_outline),
                              onPressed: _busy
                                  ? null
                                  : () => _change(<String, Object?>{
                                      'action': 'remove',
                                      'id': item['id'],
                                      'listId': _activeListId,
                                    }),
                            )
                          : null,
                    ),
                  )
                  .toList(),
            ),
          ),
        ],
      ),
    ),
  );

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
        title: const Text('Create private list'),
        content: TextField(
          autofocus: true,
          decoration: const InputDecoration(labelText: 'List name'),
          onChanged: (String value) => name = value,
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
        title: const Text('Edit item'),
        content: TextFormField(
          initialValue: editedText,
          autofocus: true,
          decoration: const InputDecoration(labelText: 'Item'),
          onChanged: (String value) => editedText = value,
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
