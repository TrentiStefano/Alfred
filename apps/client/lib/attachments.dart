import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter/semantics.dart' show SemanticsRole;
import 'package:http/http.dart' as http;
import 'package:material_ui/material_ui.dart';

import 'alfred_theme.dart';
import 'attachment_opener.dart';
import 'attachment_picker.dart';
import 'ws_protocol.dart';

/// Shown when a message would carry more than [maxAttachmentsPerMessage].
const String tooManyAttachments =
    'You can attach up to $maxAttachmentsPerMessage photos or files to a message.';

/// Shown when a photo or file is over [maxAttachmentBytes].
const String attachmentTooLarge = 'Attachments can be at most 10 MB.';

/// The daemon refused an upload, with words the person can act on.
class AttachmentUploadException implements Exception {
  const AttachmentUploadException(this.message);

  final String message;

  @override
  String toString() => message;
}

/// The signed-in Profile's Attachments on the daemon: upload, and fetch
/// bytes, which never change behind an id and so are kept once fetched.
class AttachmentClient {
  AttachmentClient({
    required this.daemonBaseUri,
    required this.token,
    required http.Client httpClient,
  }) : _http = httpClient;

  final Uri daemonBaseUri;
  final String token;
  final http.Client _http;
  final Map<String, Future<Uint8List>> _bytes = <String, Future<Uint8List>>{};

  Uri _uri(String path, [Map<String, String>? query]) => daemonBaseUri.replace(
    path: '${daemonBaseUri.path.replaceAll(RegExp(r'/$'), '')}$path',
    queryParameters: query,
  );

  Future<AttachmentRef> upload(PickedFile file, {String? threadId}) async {
    final http.Response response = await _http.post(
      _uri('/auth/attachments', <String, String>{
        'name': file.name,
        'threadId': ?threadId,
      }),
      headers: <String, String>{
        'authorization': 'Bearer $token',
        'content-type': file.mediaType,
      },
      body: file.bytes,
    );
    final Object? body = response.body.isEmpty
        ? null
        : jsonDecode(response.body);
    if (response.statusCode != 201) {
      final Object? message = body is Map<String, Object?>
          ? body['message']
          : null;
      throw AttachmentUploadException(
        message is String && message.isNotEmpty
            ? message
            : 'Alfred couldn\'t keep this attachment.',
      );
    }
    final Map<String, Object?> record = Map<String, Object?>.of(
      body! as Map<String, Object?>,
    )..removeWhere((String key, _) => !_refFields.contains(key));
    final AttachmentRef ref = AttachmentRef.fromJsonObject(
      record,
      'attachment',
    );
    _bytes[ref.id] = Future<Uint8List>.value(file.bytes);
    return ref;
  }

  /// The Profile's Attachments, newest first, as Settings lists them.
  Future<List<StoredAttachment>> list() async {
    final http.Response response = await _http.get(
      _uri('/auth/attachments'),
      headers: <String, String>{'authorization': 'Bearer $token'},
    );
    if (response.statusCode != 200) {
      throw const AttachmentUploadException(
        'Alfred couldn\'t load your attachments.',
      );
    }
    final Map<String, Object?> body =
        jsonDecode(response.body) as Map<String, Object?>;
    return <StoredAttachment>[
      for (final Object? record in body['attachments']! as List<Object?>)
        StoredAttachment.fromJson(record! as Map<String, Object?>),
    ];
  }

  /// Removes an Attachment for good: its bytes are deleted on the daemon.
  Future<void> remove(String id) async {
    final http.Response response = await _http.delete(
      _uri('/auth/attachments/$id'),
      headers: <String, String>{'authorization': 'Bearer $token'},
    );
    if (response.statusCode != 204 && response.statusCode != 404) {
      throw const AttachmentUploadException(
        'Alfred couldn\'t remove this attachment.',
      );
    }
    unawaited(_bytes.remove(id));
  }

  static const Set<String> _refFields = <String>{
    'id',
    'name',
    'kind',
    'mediaType',
    'size',
    'removed',
  };

  /// The Attachment's bytes, fetched once.
  Future<Uint8List> bytes(String id) => _bytes.putIfAbsent(id, () async {
    final http.Response response = await _http.get(
      _uri('/auth/attachments/$id'),
      headers: <String, String>{'authorization': 'Bearer $token'},
    );
    if (response.statusCode != 200) {
      unawaited(Future<void>(() => _bytes.remove(id)));
      throw AttachmentUploadException('Attachment $id is not available.');
    }
    return response.bodyBytes;
  });
}

/// An Attachment as Settings lists it: what a message shows, plus when it was
/// kept and the Thread it came from.
class StoredAttachment {
  const StoredAttachment({
    required this.ref,
    required this.createdAt,
    this.threadId,
  });

  factory StoredAttachment.fromJson(Map<String, Object?> json) {
    final Map<String, Object?> refFields = Map<String, Object?>.of(json)
      ..removeWhere(
        (String key, _) => !AttachmentClient._refFields.contains(key),
      );
    return StoredAttachment(
      ref: AttachmentRef.fromJsonObject(refFields, 'attachment'),
      createdAt: DateTime.parse(json['createdAt']! as String),
      threadId: json['threadId'] as String?,
    );
  }

  final AttachmentRef ref;
  final DateTime createdAt;
  final String? threadId;
}

/// One photo or file waiting in the Chat composer: uploading, then ready.
class PendingAttachment {
  PendingAttachment._(
    this.key,
    this.name,
    this.isPhoto,
    this.preview, [
    this.size,
  ]);

  final int key;
  final String name;

  /// A file's size in bytes, shown on its tile.
  final int? size;
  final bool isPhoto;

  /// The picked bytes, for the thumbnail while it uploads.
  final Uint8List? preview;
  AttachmentRef? ref;

  bool get uploading => ref == null;
}

/// The Attachments the next message carries, as the Chat composer shows them.
class ComposerAttachments extends ChangeNotifier {
  ComposerAttachments(this._client, {this.threadId});

  final AttachmentClient _client;
  String? threadId;
  final List<PendingAttachment> _items = <PendingAttachment>[];
  int _nextKey = 0;
  String? _notice;
  bool _disposed = false;

  AttachmentClient get client => _client;
  List<PendingAttachment> get items =>
      List<PendingAttachment>.unmodifiable(_items);
  bool get isEmpty => _items.isEmpty;
  bool get isFull => _items.length >= maxAttachmentsPerMessage;

  /// Every Attachment has finished uploading.
  bool get ready => _items.every((PendingAttachment item) => !item.uploading);

  /// What the Chat composer says about the last refusal, until the next change.
  String? get notice => _notice;

  List<AttachmentRef> get refs => <AttachmentRef>[
    for (final PendingAttachment item in _items)
      if (item.ref != null) item.ref!,
  ];

  void _changed() {
    if (!_disposed) notifyListeners();
  }

  /// Adds what was picked, up to [maxAttachmentsPerMessage], and uploads it.
  void add(List<PickedFile> files) {
    _notice = null;
    for (final PickedFile file in files) {
      if (isFull) {
        _notice = tooManyAttachments;
        break;
      }
      if (file.bytes.length > maxAttachmentBytes) {
        _notice = attachmentTooLarge;
        continue;
      }
      final PendingAttachment item = PendingAttachment._(
        _nextKey++,
        file.name,
        file.isPhoto,
        file.bytes,
        file.bytes.length,
      );
      _items.add(item);
      unawaited(_upload(item, file));
    }
    _changed();
  }

  Future<void> _upload(PendingAttachment item, PickedFile file) async {
    try {
      item.ref = await _client.upload(file, threadId: threadId);
    } on AttachmentUploadException catch (error) {
      _items.remove(item);
      _notice = error.message;
    } on Exception {
      _items.remove(item);
      _notice = 'Alfred couldn\'t keep this attachment.';
    }
    _changed();
  }

  void remove(PendingAttachment item) {
    _items.remove(item);
    _notice = null;
    _changed();
  }

  /// Puts back the Attachments of a message the daemon refused, with why.
  void restore(List<AttachmentRef> refs, String reason) {
    _items.clear();
    for (final AttachmentRef ref in refs) {
      _items.add(
        PendingAttachment._(
          _nextKey++,
          ref.name,
          ref.kind == AttachmentKind.photo,
          null,
          ref.size,
        )..ref = ref,
      );
    }
    _notice = reason;
    _changed();
  }

  void clear() {
    _items.clear();
    _notice = null;
    _changed();
  }

  @override
  void dispose() {
    _disposed = true;
    super.dispose();
  }
}

/// The "+" on the left of the Chat composer: Take photo (iPhone only),
/// Choose photo, Choose file.
class AttachButton extends StatelessWidget {
  const AttachButton({
    super.key,
    required this.picker,
    required this.onPicked,
    this.enabled = true,
    this.offerCamera = true,
  });

  final AttachmentPicker picker;
  final ValueChanged<List<PickedFile>> onPicked;
  final bool enabled;

  /// Whether "Take photo" is offered: on a phone, not on the Desktop layout.
  final bool offerCamera;

  Future<void> _open(BuildContext context) async {
    final RenderBox button = context.findRenderObject()! as RenderBox;
    final Rect anchor = button.localToGlobal(Offset.zero) & button.size;
    final AttachmentSource? source = await Navigator.of(context).push(
      _AttachMenuRoute(
        anchor: anchor,
        offerCamera: offerCamera && picker.canUseCamera,
        barrierLabel: MaterialLocalizations.of(context)
            .modalBarrierDismissLabel,
      ),
    );
    // Picked straight after the tap, so the browser still counts it as the person's own.
    if (source == null) return;
    final List<PickedFile> files = await picker.pick(source, anchor: anchor);
    if (files.isNotEmpty) onPicked(files);
  }

  @override
  Widget build(BuildContext context) {
    return IconButton(
      tooltip: 'Attach',
      icon: const Icon(Icons.add_rounded),
      onPressed: enabled ? () => unawaited(_open(context)) : null,
    );
  }
}

/// The "+" menu: a card that springs up from the "+" button, just above the Chat composer.
class _AttachMenuRoute extends PopupRoute<AttachmentSource> {
  _AttachMenuRoute({
    required this.anchor,
    required this.offerCamera,
    required this.barrierLabel,
  });

  final Rect anchor;
  final bool offerCamera;

  @override
  final String barrierLabel;

  @override
  Color? get barrierColor => Colors.black.withValues(alpha: 0.12);

  @override
  bool get barrierDismissible => true;

  @override
  Duration get transitionDuration => const Duration(milliseconds: 320);

  @override
  Duration get reverseTransitionDuration => const Duration(milliseconds: 160);

  @override
  Widget buildPage(
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
  ) {
    return _AttachMenu(
      anchor: anchor,
      offerCamera: offerCamera,
      animation: animation,
    );
  }
}

class _AttachMenu extends StatelessWidget {
  const _AttachMenu({
    required this.anchor,
    required this.offerCamera,
    required this.animation,
  });

  /// Space between the "+" button and the card above it.
  static const double _gap = 20;
  static const double _width = 248;

  final Rect anchor;
  final bool offerCamera;
  final Animation<double> animation;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Size screen = MediaQuery.sizeOf(context);
    final bool still = MediaQuery.disableAnimationsOf(context);
    // Grows from the "+" corner with a little overshoot, and shrinks back without one.
    final Animation<double> scale = still
        ? kAlwaysCompleteAnimation
        : CurvedAnimation(
            parent: animation,
            curve: Curves.easeOutBack,
            reverseCurve: Curves.easeIn,
          );
    final Animation<double> fade = CurvedAnimation(
      parent: animation,
      curve: const Interval(0, 0.5, curve: Curves.easeOut),
      reverseCurve: Curves.easeIn,
    );
    final double left = anchor.left
        .clamp(8, screen.width - _width - 8)
        .toDouble();
    return Stack(
      children: <Widget>[
        Positioned(
          left: left,
          bottom: screen.height - anchor.top + _gap,
          width: _width,
          child: FadeTransition(
            opacity: fade,
            child: ScaleTransition(
              scale: Tween<double>(begin: 0.6, end: 1).animate(scale),
              alignment: Alignment.bottomLeft,
              child: Material(
                color: colors.surfaceContainerHigh,
                elevation: 12,
                shadowColor: Colors.black.withValues(alpha: 0.3),
                shape: RoundedRectangleBorder(
                  borderRadius: BorderRadius.circular(AlfredRadii.sheet),
                  side: BorderSide(
                    color: colors.outlineVariant.withValues(alpha: 0.4),
                  ),
                ),
                clipBehavior: Clip.antiAlias,
                child: Semantics(
                  role: SemanticsRole.menu,
                  scopesRoute: true,
                  namesRoute: true,
                  explicitChildNodes: true,
                  label: 'Attach',
                  child: Padding(
                    padding: const EdgeInsets.symmetric(vertical: 8),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: <Widget>[
                        if (offerCamera)
                          const _AttachMenuItem(
                            source: AttachmentSource.camera,
                            icon: Icons.photo_camera_outlined,
                            label: 'Take photo',
                          ),
                        const _AttachMenuItem(
                          source: AttachmentSource.photos,
                          icon: Icons.photo_library_outlined,
                          label: 'Choose photo',
                        ),
                        const _AttachMenuItem(
                          source: AttachmentSource.files,
                          icon: Icons.insert_drive_file_outlined,
                          label: 'Choose file',
                        ),
                      ],
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

class _AttachMenuItem extends StatelessWidget {
  const _AttachMenuItem({
    required this.source,
    required this.icon,
    required this.label,
  });

  final AttachmentSource source;
  final IconData icon;
  final String label;

  @override
  Widget build(BuildContext context) {
    final TextTheme text = Theme.of(context).textTheme;
    return Semantics(
      role: SemanticsRole.menuItem,
      button: true,
      child: InkWell(
        onTap: () => Navigator.of(context).pop(source),
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 14),
          child: Row(
            children: <Widget>[
              Icon(icon, size: 24),
              const SizedBox(width: 16),
              Expanded(child: Text(label, style: text.titleMedium)),
            ],
          ),
        ),
      ),
    );
  }
}

/// An Attachment's photo, fetched from the Profile's store.
class AttachmentPhoto extends StatelessWidget {
  const AttachmentPhoto({
    super.key,
    required this.client,
    required this.attachment,
    this.size,
    this.fit = BoxFit.cover,
    this.preview,
  });

  final AttachmentClient client;
  final AttachmentRef? attachment;
  final double? size;
  final BoxFit fit;

  /// Bytes already on the device, shown without fetching.
  final Uint8List? preview;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final Widget placeholder = ColoredBox(
      color: colors.surfaceContainerHigh,
      child: SizedBox(width: size, height: size),
    );
    final int? cacheWidth = size == null
        ? null
        : (size! * MediaQuery.devicePixelRatioOf(context)).round();
    Widget image(Uint8List bytes) => Image.memory(
      bytes,
      width: size,
      height: size,
      fit: fit,
      cacheWidth: cacheWidth,
      gaplessPlayback: true,
      errorBuilder: (_, _, _) => placeholder,
    );
    final Uint8List? local = preview;
    if (local != null) return image(local);
    final AttachmentRef? ref = attachment;
    if (ref == null) return placeholder;
    return FutureBuilder<Uint8List>(
      future: client.bytes(ref.id),
      builder: (BuildContext context, AsyncSnapshot<Uint8List> snapshot) =>
          snapshot.hasData ? image(snapshot.data!) : placeholder,
    );
  }
}

/// The photos and files waiting in the Chat composer, each with a remove button.
class PendingAttachmentStrip extends StatelessWidget {
  const PendingAttachmentStrip({super.key, required this.attachments});

  final ComposerAttachments attachments;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return ListenableBuilder(
      listenable: attachments,
      builder: (BuildContext context, _) {
        final String? notice = attachments.notice;
        if (attachments.isEmpty && notice == null) {
          return const SizedBox.shrink();
        }
        return Padding(
          padding: const EdgeInsets.only(top: 8, bottom: 4),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              if (attachments.items.isNotEmpty)
                SizedBox(
                  height: 64,
                  child: ListView.separated(
                    scrollDirection: Axis.horizontal,
                    itemCount: attachments.items.length,
                    separatorBuilder: (_, _) => const SizedBox(width: 8),
                    itemBuilder: (BuildContext context, int index) =>
                        _PendingTile(
                          attachments: attachments,
                          item: attachments.items[index],
                        ),
                  ),
                ),
              if (notice != null)
                Padding(
                  padding: const EdgeInsets.only(top: 6, left: 2),
                  child: Text(
                    notice,
                    style: TextStyle(color: colors.error, fontSize: 13),
                  ),
                ),
            ],
          ),
        );
      },
    );
  }
}

class _PendingTile extends StatelessWidget {
  const _PendingTile({required this.attachments, required this.item});

  final ComposerAttachments attachments;
  final PendingAttachment item;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return SizedBox(
      width: 64,
      height: 64,
      child: Stack(
        children: <Widget>[
          Positioned.fill(
            child: ClipRRect(
              borderRadius: BorderRadius.circular(AlfredRadii.innerBlock),
              child: item.isPhoto
                  ? AttachmentPhoto(
                      client: attachments.client,
                      attachment: item.ref,
                      preview: item.preview,
                      size: 64,
                    )
                  : ColoredBox(
                      color: colors.surfaceContainerHigh,
                      child: Padding(
                        padding: const EdgeInsets.all(6),
                        child: Column(
                          mainAxisAlignment: MainAxisAlignment.center,
                          children: <Widget>[
                            Icon(
                              Icons.description_outlined,
                              size: 20,
                              color: colors.onSurfaceVariant,
                            ),
                            Text(
                              item.name,
                              maxLines: 1,
                              overflow: TextOverflow.ellipsis,
                              style: const TextStyle(fontSize: 10),
                            ),
                            if (item.size != null)
                              Text(
                                formatAttachmentSize(item.size!),
                                maxLines: 1,
                                style: TextStyle(
                                  fontSize: 9,
                                  color: colors.onSurfaceVariant,
                                ),
                              ),
                          ],
                        ),
                      ),
                    ),
            ),
          ),
          if (item.uploading)
            const Positioned.fill(
              child: Center(
                child: SizedBox(
                  width: 20,
                  height: 20,
                  child: CircularProgressIndicator(strokeWidth: 2),
                ),
              ),
            ),
          Positioned(
            top: 0,
            right: 0,
            child: Semantics(
              button: true,
              label: 'Remove ${item.name}',
              child: Tooltip(
                message: 'Remove ${item.name}',
                child: InkResponse(
                  onTap: () => attachments.remove(item),
                  radius: 14,
                  child: Container(
                    width: 22,
                    height: 22,
                    decoration: BoxDecoration(
                      color: colors.inverseSurface.withValues(alpha: 0.75),
                      shape: BoxShape.circle,
                    ),
                    child: Icon(
                      Icons.close_rounded,
                      size: 14,
                      color: colors.onInverseSurface,
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      ),
    );
  }
}

String formatAttachmentSize(int bytes) {
  if (bytes < 1024) return '$bytes B';
  if (bytes < 1024 * 1024) return '${(bytes / 1024).round()} KB';
  return '${(bytes / (1024 * 1024)).toStringAsFixed(1)} MB';
}

/// A message's photos as thumbnails, which open full-screen, and its files as
/// chips with name and size.
class MessageAttachments extends StatelessWidget {
  const MessageAttachments({
    super.key,
    required this.client,
    required this.attachments,
    this.opener = openAttachmentFile,
  });

  final AttachmentClient client;
  final List<AttachmentRef> attachments;

  /// What a tap on a file chip does with the file's bytes.
  final AttachmentOpener opener;

  Future<void> _open(BuildContext context, AttachmentRef attachment) async {
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    try {
      await opener(attachment, await client.bytes(attachment.id));
    } on Object {
      messenger.showSnackBar(
        const SnackBar(content: Text('Alfred couldn\'t open this file.')),
      );
    }
  }

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    return Wrap(
      spacing: 6,
      runSpacing: 6,
      children: <Widget>[
        for (final AttachmentRef attachment in attachments)
          if (attachment.removed)
            Chip(
              avatar: const Icon(Icons.hide_image_outlined, size: 16),
              label: Text('Removed', style: TextStyle(color: colors.outline)),
            )
          else if (attachment.kind == AttachmentKind.photo)
            Semantics(
              button: true,
              image: true,
              label: 'Photo ${attachment.name}',
              child: GestureDetector(
                key: ValueKey<String>('attachment-${attachment.id}'),
                onTap: () => showAttachmentPhoto(context, client, attachment),
                child: ClipRRect(
                  borderRadius: BorderRadius.circular(AlfredRadii.control),
                  child: AttachmentPhoto(
                    client: client,
                    attachment: attachment,
                    size: 112,
                  ),
                ),
              ),
            )
          else
            ActionChip(
              key: ValueKey<String>('attachment-${attachment.id}'),
              tooltip: 'Open ${attachment.name}',
              avatar: const Icon(Icons.description_outlined, size: 16),
              label: Text(
                '${attachment.name} · ${formatAttachmentSize(attachment.size)}',
              ),
              onPressed: () => unawaited(_open(context, attachment)),
            ),
      ],
    );
  }
}

/// Opens [attachment] full-screen; pinch to zoom, tap Close to leave.
Future<void> showAttachmentPhoto(
  BuildContext context,
  AttachmentClient client,
  AttachmentRef attachment,
) => showDialog<void>(
  context: context,
  barrierColor: Colors.black,
  useSafeArea: false,
  builder: (BuildContext context) => Dialog.fullscreen(
    backgroundColor: Colors.black,
    child: Stack(
      children: <Widget>[
        Positioned.fill(
          child: InteractiveViewer(
            maxScale: 5,
            child: Center(
              child: AttachmentPhoto(
                client: client,
                attachment: attachment,
                fit: BoxFit.contain,
              ),
            ),
          ),
        ),
        SafeArea(
          child: Align(
            alignment: Alignment.topRight,
            child: IconButton(
              tooltip: 'Close',
              color: Colors.white,
              onPressed: () => Navigator.of(context).pop(),
              icon: const Icon(Icons.close_rounded),
            ),
          ),
        ),
      ],
    ),
  ),
);
