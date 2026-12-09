import 'ws_protocol.dart';

/// Where each Interrupted marker goes: Agent message id to the character
/// offset in that message's text after which the Profile stopped listening.
///
/// An [Interruption] offset counts into the reply to its turn, which is the
/// texts of the Agent messages after the Owner message with its request id,
/// each trimmed, joined with a blank line. This finds the message that holds
/// the offset and where in its own text it falls.
Map<String, int> interruptionOffsets(ThreadSnapshot thread) {
  final Map<String, int> offsets = <String, int>{};
  final List<ThreadMessage> messages = thread.messages;
  for (final Interruption interruption in thread.interruptions ?? const []) {
    final int owner = messages.lastIndexWhere(
      (ThreadMessage m) =>
          m.role == ThreadMessageRole.owner &&
          m.requestId == interruption.requestId,
    );
    if (owner < 0) continue;
    int start = 0;
    for (int i = owner + 1; i < messages.length; i++) {
      final ThreadMessage message = messages[i];
      if (message.role == ThreadMessageRole.owner) break;
      if (message.handoff != null) continue;
      final String trimmed = message.text.trim();
      if (trimmed.isEmpty) continue;
      if (interruption.offset <= start + trimmed.length) {
        final int lead = message.text.length - message.text.trimLeft().length;
        final int local = lead + (interruption.offset - start);
        offsets[message.id] = local.clamp(0, message.text.length);
        break;
      }
      start += trimmed.length + 2;
    }
  }
  return offsets;
}
