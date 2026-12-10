import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

class _Sink implements WebSocketSink {
  _Sink(this._inner);
  final StreamSink<Object?> _inner;
  @override
  void add(Object? data) => _inner.add(data);
  @override
  void addError(Object error, [StackTrace? stackTrace]) {}
  @override
  Future<void> addStream(Stream<Object?> stream) => _inner.addStream(stream);
  @override
  Future<void> close([int? closeCode, String? closeReason]) => _inner.close();
  @override
  Future<void> get done => _inner.done;
}

class _Socket extends StreamChannelMixin<Object?> implements WebSocketChannel {
  final StreamChannelController<Object?> _controller =
      StreamChannelController<Object?>(sync: true);
  void send(Map<String, Object?> event) =>
      _controller.local.sink.add(jsonEncode(event));
  @override
  Stream<Object?> get stream => _controller.foreign.stream;
  @override
  WebSocketSink get sink => _Sink(_controller.foreign.sink);
  @override
  Future<void> get ready => Future<void>.value();
  @override
  String? get protocol => null;
  @override
  int? get closeCode => null;
  @override
  String? get closeReason => null;
}

class _Audio implements VoiceAudio {
  int recordings = 0;
  final List<Uint8List> played = <Uint8List>[];
  Completer<void>? _clip;

  void finishClip() => _finish();

  void _finish() {
    if (_clip case final Completer<void> clip when !clip.isCompleted) {
      clip.complete();
    }
  }

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async => recordings++;
  @override
  void stop() {}
  @override
  Future<void> play(Uint8List wav) {
    played.add(wav);
    return (_clip = Completer<void>()).future;
  }

  @override
  void interrupt() => _finish();
  @override
  void dispose() {}
}

String _frame(int index, String text, {List<int>? audio, int ms = 1000}) =>
    '${jsonEncode(<String, Object?>{'type': 'sentence', 'index': index, 'text': text, 'language': 'en', 'durationMs': audio == null ? 0 : ms, 'audio': audio == null ? null : base64Encode(audio)})}\n';

void main() {
  late _Audio audio;
  late _Socket socket;
  late StreamController<List<int>> body;
  late bool aborted;
  late int replyRequests;
  late List<Map<String, Object?>> interruptions;
  late VoiceInput voice;

  Future<void> speakTurn() async {
    await voice.checkAvailability();
    await voice.start(handsFree: true);
    await pumpEventQueue();
    socket.send(<String, Object?>{'type': 'ready'});
    socket.send(<String, Object?>{
      'type': 'final',
      'text': 'Hello',
      'language': 'en',
    });
    await pumpEventQueue();
  }

  setUp(() {
    audio = _Audio();
    socket = _Socket();
    body = StreamController<List<int>>();
    aborted = false;
    replyRequests = 0;
    interruptions = <Map<String, Object?>>[];
    voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:4040'),
      token: 't',
      audio: audio,
      pause: (Duration _) async {},
      channelFactory: (Uri _) => socket,
      onFinal: (String _) {},
      onDraft: (String _) {},
      onVoiceTurn: (String _) => 'turn-1',
      httpClient: MockClient.streaming((
        http.BaseRequest request,
        http.ByteStream bodyStream,
      ) async {
        if (request.url.path == '/voice/status') {
          return http.StreamedResponse(
            Stream<List<int>>.value(
              utf8.encode('{"dictation":true,"conversation":true}'),
            ),
            200,
          );
        }
        if (request.url.path == '/voice/interrupt') {
          interruptions.add(
            jsonDecode(utf8.decode(await bodyStream.toBytes()))
                as Map<String, Object?>,
          );
          expect(request.headers['authorization'], 'Bearer t');
          return http.StreamedResponse(const Stream<List<int>>.empty(), 204);
        }
        replyRequests++;
        unawaited(
          (request as http.Abortable).abortTrigger!.then((_) {
            aborted = true;
          }),
        );
        return http.StreamedResponse(body.stream, 200);
      }),
    )!;
  });

  test('plays streamed sentences back to back in one request', () async {
    await speakTurn();
    expect(replyRequests, 1);
    body.add(utf8.encode(_frame(0, 'First.', audio: <int>[1])));
    body.add(utf8.encode(_frame(1, '(code in the Thread)')));
    body.add(utf8.encode(_frame(2, 'Last.', audio: <int>[3])));
    await pumpEventQueue();
    expect(voice.speaking, isTrue);
    expect(voice.currentSentence?.text, 'First.');
    expect(voice.currentSentence?.duration, const Duration(seconds: 1));
    expect(audio.played, <List<int>>[
      <int>[1],
    ]);

    audio.finishClip();
    await pumpEventQueue();
    expect(voice.lastFinishedIndex, 1);
    expect(voice.currentSentence?.text, 'Last.');
    expect(audio.played, hasLength(2));

    body.add(utf8.encode('{"type":"done","sentences":3}\n'));
    await body.close();
    audio.finishClip();
    await pumpEventQueue();
    expect(voice.currentSentence, isNull);
    expect(voice.lastFinishedIndex, 2);
    expect(audio.recordings, 2, reason: 'listening resumes after the reply');
    expect(replyRequests, 1);
  });

  test(
    'interrupting cancels the request and keeps the stopping point',
    () async {
      await speakTurn();
      body.add(utf8.encode(_frame(0, 'First.', audio: <int>[1])));
      body.add(utf8.encode(_frame(1, 'Second.', audio: <int>[2])));
      await pumpEventQueue();
      audio.finishClip();
      await pumpEventQueue();
      expect(voice.currentSentence?.index, 1);

      voice.interrupt();
      await pumpEventQueue();
      expect(aborted, isTrue);
      expect(audio.played, hasLength(2));
      expect(voice.currentSentence, isNull);
      expect(voice.lastFinishedIndex, 0);
      expect(voice.speaking, isFalse);
      expect(interruptions, <Map<String, Object?>>[
        <String, Object?>{'requestId': 'turn-1', 'afterSentence': 0},
      ]);
    },
  );

  test(
    'interrupting while the next sentence is synthesized still stops the reply',
    () async {
      await speakTurn();
      body.add(utf8.encode(_frame(0, 'First.', audio: <int>[1])));
      await pumpEventQueue();
      audio.finishClip();
      await pumpEventQueue();
      expect(voice.speaking, isFalse, reason: 'waiting for sentence 1');

      voice.interrupt();
      await pumpEventQueue();
      expect(aborted, isTrue);
      expect(interruptions, <Map<String, Object?>>[
        <String, Object?>{'requestId': 'turn-1', 'afterSentence': 0},
      ]);
    },
  );

  test('interrupting when nothing is being spoken reports nothing', () async {
    await speakTurn();
    voice.interrupt();
    await pumpEventQueue();
    expect(aborted, isFalse);
    expect(interruptions, isEmpty);
  });

  test('ending voice mode cancels the request', () async {
    await speakTurn();
    voice.cancel();
    await pumpEventQueue();
    expect(aborted, isTrue);
    expect(voice.active, isFalse);
  });
}
