import 'dart:async';
import 'dart:convert';
import 'dart:typed_data';

import 'package:alfred_client/activity_status_line.dart';
import 'package:alfred_client/agent_appearance.dart';
import 'package:alfred_client/approval_card.dart';
import 'package:alfred_client/voice_audio.dart';
import 'package:alfred_client/voice_captions.dart';
import 'package:alfred_client/ws_protocol.dart';
import 'package:alfred_client/voice_input.dart';
import 'package:alfred_client/voice_mode_screen.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:http/http.dart' as http;
import 'package:http/testing.dart';
import 'package:flutter/rendering.dart';
import 'package:material_ui/material_ui.dart';
import 'package:stream_channel/stream_channel.dart';
import 'package:web_socket_channel/web_socket_channel.dart';

final class _FakeAudio implements VoiceAudio {
  void Function(Uint8List)? onChunk;
  Completer<void>? playing;
  int started = 0;
  int interrupted = 0;

  @override
  Future<void> start(
    void Function(Uint8List) onChunk,
    void Function() onLost,
  ) async {
    started++;
    this.onChunk = onChunk;
  }

  @override
  void stop() {}

  @override
  Future<void> play(Uint8List wav) {
    playing = Completer<void>();
    return playing!.future;
  }

  @override
  void interrupt() {
    interrupted++;
    final Completer<void>? current = playing;
    if (current != null && !current.isCompleted) current.complete();
  }

  @override
  void dispose() {}
}

final class _FakeSink implements WebSocketSink {
  _FakeSink(this._inner);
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

final class _FakeChannel extends StreamChannelMixin<Object?>
    implements WebSocketChannel {
  _FakeChannel() : _controller = StreamChannelController<Object?>(sync: true) {
    _sink = _FakeSink(_controller.foreign.sink);
  }
  final StreamChannelController<Object?> _controller;
  late final _FakeSink _sink;
  @override
  Stream<Object?> get stream => _controller.foreign.stream;
  @override
  WebSocketSink get sink => _sink;
  @override
  Future<void> get ready => Future<void>.value();
  @override
  int? get closeCode => null;
  @override
  String? get closeReason => null;
  @override
  String? get protocol => null;

  void send(Map<String, Object?> event) =>
      _controller.local.sink.add(jsonEncode(event));
}

/// A streamed reply of one spoken sentence, in the daemon's frame format.
const String _oneSentenceReply =
    '{"type":"sentence","index":0,"text":"Done.","language":"en",'
    '"durationMs":500,"audio":"AQ=="}\n{"type":"done","sentences":1}\n';

void main() {
  late _FakeAudio audio;
  late List<_FakeChannel> channels;
  late Completer<http.Response> reply;
  late VoiceInput voice;
  late List<Map<String, Object?>> interruptions;
  var ended = 0;
  late List<Completer<void>> holds;

  Future<void> pumpScreen(
    WidgetTester tester, {
    Size size = const Size(390, 844),
    bool reduceMotion = false,
    Widget? activity,
    Widget? approvals,
    AgentAppearance agent = const AgentAppearance(
      name: 'Alfred',
      ink: AgentInk.plum,
    ),
  }) async {
    tester.view.physicalSize = size;
    tester.view.devicePixelRatio = 1;
    addTearDown(tester.view.reset);
    ended = 0;
    audio = _FakeAudio();
    channels = <_FakeChannel>[];
    holds = <Completer<void>>[];
    reply = Completer<http.Response>();
    interruptions = <Map<String, Object?>>[];
    voice = VoiceInput.available(
      daemon: Uri.parse('http://127.0.0.1:4040'),
      token: 't',
      httpClient: MockClient((http.Request request) {
        if (request.url.path == '/voice/interrupt') {
          interruptions.add(jsonDecode(request.body) as Map<String, Object?>);
          return Future<http.Response>.value(http.Response('', 204));
        }
        return reply.future;
      }),
      onFinal: (String _) {},
      onVoiceTurn: (String _) => 'req-1',
      onDraft: (String _) {},
      audio: audio,
      pause: (Duration duration) {
        final Completer<void> hold = Completer<void>();
        holds.add(hold);
        return hold.future;
      },
      channelFactory: (Uri _) {
        final _FakeChannel channel = _FakeChannel();
        channels.add(channel);
        return channel;
      },
    )!;
    voice.enabled = true;
    voice.conversationEnabled = true;
    addTearDown(voice.dispose);
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(size: size, disableAnimations: reduceMotion),
          child: VoiceModeScreen(
            voice: voice,
            agent: agent,
            onEnd: () {
              ended++;
              voice.cancel();
            },
            activity: activity,
            approvals: approvals,
          ),
        ),
      ),
    );
    await voice.start(handsFree: true);
    await tester.pump();
    channels.last.send(<String, Object?>{'type': 'ready'});
    await tester.pump();
  }

  VoiceShape shape(WidgetTester tester) =>
      tester.widget<VoiceShape>(find.byType(VoiceShape));

  String phase(WidgetTester tester) => tester
      .widget<Text>(find.byKey(const ValueKey<String>('voice-phase')))
      .data!;

  Future<void> toThinking(WidgetTester tester) async {
    channels.last.send(<String, Object?>{'type': 'final', 'text': 'Hello'});
    await tester.pump();
  }

  Future<void> toSpeaking(WidgetTester tester) async {
    await toThinking(tester);
    reply.complete(http.Response(_oneSentenceReply, 200));
    await tester.pump();
    await tester.pump();
  }

  String sentenceFrame(
    int index,
    String text,
    int durationMs, {
    bool audio = true,
  }) =>
      '{"type":"sentence","index":$index,"text":"$text","language":"en",'
      '"durationMs":$durationMs,"audio":${audio ? '"AQ=="' : 'null'}}\n';

  String joined(List<String> sentences) => sentences.join();

  String doneAfter(List<String> sentences) =>
      '${sentences.join()}{"type":"done","sentences":${sentences.length}}\n';

  /// The words of a caption that are showing, not hidden for layout only.
  String shown(WidgetTester tester, String key) {
    final Text text = tester.widget<Text>(find.byKey(ValueKey<String>(key)));
    final StringBuffer out = StringBuffer();
    text.textSpan!.visitChildren((InlineSpan span) {
      if (span is TextSpan && span.style?.color?.a != 0) out.write(span.text);
      return true;
    });
    return out.toString().trim();
  }

  Future<void> startReply(WidgetTester tester, String frames) async {
    await toThinking(tester);
    reply.complete(http.Response(frames, 200));
    await tester.pump();
    await tester.pump();
  }

  test('revealedWordCount weights words by length and ends with the clip', () {
    const List<String> words = <String>['a', 'bbbbbbb', 'cc'];
    const Duration clip = Duration(seconds: 10);
    expect(revealedWordCount(words, Duration.zero, clip), 1);
    expect(revealedWordCount(words, const Duration(seconds: 1), clip), 1);
    expect(revealedWordCount(words, const Duration(seconds: 3), clip), 2);
    expect(revealedWordCount(words, const Duration(seconds: 8), clip), 2);
    expect(revealedWordCount(words, const Duration(seconds: 9), clip), 3);
    expect(revealedWordCount(words, clip, clip), 3);
    expect(revealedWordCount(words, Duration.zero, Duration.zero), 3);
  });

  testWidgets('no caption shows before the audio starts', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await toThinking(tester);
    expect(
      find.byKey(const ValueKey<String>('voice-caption-current')),
      findsNothing,
    );
    reply.complete(
      http.Response(
        doneAfter(<String>[sentenceFrame(0, 'Buy milk and eggs today.', 4000)]),
        200,
      ),
    );
    await tester.pump();
    await tester.pump();
    expect(shown(tester, 'voice-caption-current'), 'Buy');
  });

  testWidgets('words reveal at the clip pace and finish near its end', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await startReply(
      tester,
      sentenceFrame(0, 'Buy milk and eggs today.', 4000),
    );
    expect(shown(tester, 'voice-caption-current'), 'Buy');
    await tester.pump(const Duration(milliseconds: 1000));
    final String quarter = shown(tester, 'voice-caption-current');
    expect(quarter, isNot('Buy'));
    expect('Buy milk and eggs today.', startsWith(quarter));
    expect(quarter, isNot('Buy milk and eggs today.'));
    await tester.pump(const Duration(milliseconds: 2500));
    expect(
      shown(tester, 'voice-caption-current'),
      isNot('Buy milk and eggs today.'),
    );
    await tester.pump(const Duration(milliseconds: 500));
    expect(shown(tester, 'voice-caption-current'), 'Buy milk and eggs today.');
  });

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'the current sentence is large and the previous one fades above it at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        await pumpScreen(tester, size: size);
        await startReply(
          tester,
          joined(<String>[
            sentenceFrame(0, 'First sentence here.', 1000),
            sentenceFrame(1, 'Second sentence now.', 1000),
          ]),
        );
        audio.playing!.complete();
        await tester.pump();
        await tester.pump();
        final Finder previous = find.byKey(
          const ValueKey<String>('voice-caption-previous'),
        );
        final Finder current = find.byKey(
          const ValueKey<String>('voice-caption-current'),
        );
        expect(find.text('First sentence here.'), findsOneWidget);
        expect(shown(tester, 'voice-caption-current'), 'Second');
        final double slideStart = tester.getTopLeft(previous).dy;
        await tester.pump(const Duration(milliseconds: 300));
        expect(
          tester.getTopLeft(previous).dy,
          lessThan(slideStart),
          reason: 'the finished sentence slides up out of the current line',
        );
        expect(
          tester.getBottomLeft(previous).dy,
          lessThanOrEqualTo(tester.getTopLeft(current).dy),
        );
        expect(
          tester.widget<Text>(previous).style!.color!.a,
          lessThan(
            tester
                .widget<Text>(find.byKey(const ValueKey<String>('voice-phase')))
                .style!
                .color!
                .a,
          ),
        );
        final double currentSize =
            tester
                .renderObject<RenderParagraph>(current)
                .text
                .style!
                .fontSize ??
            0;
        final double previousSize =
            tester
                .renderObject<RenderParagraph>(previous)
                .text
                .style!
                .fontSize ??
            0;
        expect(currentSize, greaterThan(previousSize));
        final Rect screen = tester.getRect(find.byType(VoiceModeScreen));
        expect(screen.contains(tester.getRect(current).topLeft), isTrue);
        expect(screen.contains(tester.getRect(previous).bottomRight), isTrue);
        // The sentence before the previous one has slid out.
        audio.playing!.complete();
        await tester.pump();
        await tester.pump(const Duration(seconds: 1));
      },
    );
  }

  testWidgets('older sentences are dropped, only current and previous remain', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await startReply(
      tester,
      joined(<String>[
        sentenceFrame(0, 'One one.', 500),
        sentenceFrame(1, 'Two two.', 500),
        sentenceFrame(2, 'Three three.', 500),
      ]),
    );
    for (int i = 0; i < 2; i++) {
      audio.playing!.complete();
      await tester.pump();
      await tester.pump();
    }
    expect(find.text('One one.'), findsNothing);
    expect(find.text('Two two.'), findsOneWidget);
    expect(shown(tester, 'voice-caption-current'), 'Three');
  });

  testWidgets('stand-in captions appear in order, readable, without audio', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await startReply(
      tester,
      doneAfter(<String>[
        sentenceFrame(0, '(code in the Thread)', 0, audio: false),
        sentenceFrame(1, '(table in the Thread)', 0, audio: false),
      ]),
    );
    expect(shown(tester, 'voice-caption-current'), '(code in the Thread)');
    expect(audio.playing, isNull);
    holds.first.complete();
    await tester.pump();
    await tester.pump();
    expect(shown(tester, 'voice-caption-current'), '(table in the Thread)');
    expect(find.text('(code in the Thread)'), findsOneWidget);
  });

  testWidgets(
    'Alfred\'s caption replaces the live caption and is replaced after',
    (WidgetTester tester) async {
      await pumpScreen(tester);
      channels.last.send(<String, Object?>{
        'type': 'partial',
        'text': 'Buy mi',
      });
      await tester.pump();
      expect(
        find.byKey(const ValueKey<String>('voice-caption-live')),
        findsOneWidget,
      );
      channels.last.send(<String, Object?>{
        'type': 'final',
        'text': 'Buy milk',
      });
      await tester.pump();
      expect(find.text('Buy mi'), findsNothing);
      reply.complete(
        http.Response(doneAfter(<String>[sentenceFrame(0, 'Done.', 500)]), 200),
      );
      await tester.pump();
      await tester.pump();
      expect(
        find.byKey(const ValueKey<String>('voice-caption-live')),
        findsNothing,
      );
      expect(shown(tester, 'voice-caption-current'), 'Done.');
      audio.playing!.complete();
      await tester.pump();
      await tester.pump();
      channels.last.send(<String, Object?>{'type': 'ready'});
      channels.last.send(<String, Object?>{
        'type': 'partial',
        'text': 'Thanks',
      });
      await tester.pump();
      expect(
        find.byKey(const ValueKey<String>('voice-caption-current')),
        findsNothing,
      );
      expect(find.text('Thanks'), findsOneWidget);
    },
  );

  const Approval approval = Approval(
    id: 'apv-1',
    agentName: 'Alfred',
    threadId: 'main',
    tool: 'alfred_save_note',
    toolLabel: 'Save a note',
    risk: ApprovalRisk.write,
    arguments: <String, Object?>{'text': 'Buy stamps'},
    digest: 'd',
    status: ApprovalStatus.pending,
    createdAt: '2026-12-06T12:00:00.000Z',
    expiresAt: '2026-12-13T12:00:00.000Z',
  );

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets(
      'an Approval pauses the microphone and its card shows at ${size.width.toInt()}x${size.height.toInt()}',
      (WidgetTester tester) async {
        final List<ApprovalDecision> answers = <ApprovalDecision>[];
        await pumpScreen(
          tester,
          size: size,
          approvals: ApprovalCard(
            approval: approval,
            answering: false,
            onAnswer: (
              ApprovalDecision decision, {
              String? note,
              String? password,
              bool allowFromNowOn = false,
            }) => answers.add(decision),
          ),
        );
        voice.holdForApproval();
        await tester.pump();
        expect(phase(tester), 'Paused');
        expect(voice.microphoneOpen, isFalse);
        expect(find.byType(ApprovalCard), findsOneWidget);
        final Rect screen = tester.getRect(find.byType(VoiceModeScreen));
        expect(
          screen.contains(
            tester.getRect(find.byType(ApprovalCard)).bottomRight,
          ),
          isTrue,
        );
        await tester.tap(find.widgetWithText(FilledButton, 'Approve'));
        expect(answers, <ApprovalDecision>[ApprovalDecision.approve]);
      },
    );
  }

  testWidgets('listening resumes after the answer, once the reply finishes', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await toThinking(tester);
    voice.holdForApproval();
    await tester.pump();
    expect(phase(tester), 'Paused');
    // The Approval is answered while the reply is still being played.
    reply.complete(
      http.Response(doneAfter(<String>[sentenceFrame(0, 'Saved.', 500)]), 200),
    );
    await tester.pump();
    await tester.pump();
    voice.releaseApproval();
    await tester.pump();
    expect(audio.started, 1);
    expect(phase(tester), 'Speaking');
    audio.playing!.complete();
    await tester.pump();
    await tester.pump();
    expect(audio.started, 2);
    channels.last.send(<String, Object?>{'type': 'ready'});
    await tester.pump();
    expect(phase(tester), 'Listening');
  });

  testWidgets('a held microphone reopens when the Approval is answered', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    voice.holdForApproval();
    await tester.pump();
    expect(voice.microphoneOpen, isFalse);
    voice.releaseApproval();
    await tester.pump();
    expect(audio.started, 2);
  });

  testWidgets('Unmute does not listen while an Approval waits', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await tester.tap(find.byTooltip('Mute'));
    voice.holdForApproval();
    await tester.pump();
    await tester.tap(find.byTooltip('Unmute'));
    await tester.pump();
    expect(audio.started, 1);
    expect(phase(tester), 'Paused');
  });

  for (final Size size in const <Size>[Size(390, 844), Size(1280, 800)]) {
    testWidgets('fills ${size.width.toInt()}x${size.height.toInt()}', (
      WidgetTester tester,
    ) async {
      await pumpScreen(tester, size: size);
      expect(tester.getSize(find.byType(VoiceModeScreen)), size);
      expect(phase(tester), 'Listening');
    });
  }

  testWidgets('shape state follows Listening, Thinking, Speaking, Paused', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    expect(phase(tester), 'Listening');
    expect(shape(tester).phase, VoicePhase.listening);
    expect(shape(tester).color, AgentInk.plum.color);
    expect(
      shape(tester).animatedIn(tester.element(find.byType(VoiceShape))),
      isTrue,
    );

    await toThinking(tester);
    expect(phase(tester), 'Thinking');
    expect(shape(tester).phase, VoicePhase.thinking);

    reply.complete(http.Response(_oneSentenceReply, 200));
    await tester.pump();
    await tester.pump();
    expect(phase(tester), 'Speaking');
    expect(shape(tester).phase, VoicePhase.speaking);

    audio.playing!.complete();
    await tester.pump();
    await tester.pump();
    await tester.tap(find.byTooltip('Mute'));
    await tester.pump();
    expect(phase(tester), 'Paused');
    expect(shape(tester).phase, VoicePhase.paused);
    expect(
      shape(tester).animatedIn(tester.element(find.byType(VoiceShape))),
      isFalse,
    );
  });

  testWidgets('shows the live caption while Listening', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    channels.last.send(<String, Object?>{'type': 'partial', 'text': 'Buy mi'});
    await tester.pump();
    expect(find.text('Buy mi'), findsOneWidget);
  });

  testWidgets('microphone level drives the Listening shape', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    expect(voice.level.value, 0);
    final ByteData loud = ByteData(64);
    for (int i = 0; i < 32; i++) {
      loud.setInt16(i * 2, 6000, Endian.little);
    }
    audio.onChunk!(loud.buffer.asUint8List());
    expect(voice.level.value, greaterThan(0.5));
  });

  testWidgets('activity caption shows while Thinking, with the subagent icon', (
    WidgetTester tester,
  ) async {
    await pumpScreen(
      tester,
      activity: const ActivityStatusLine(
        label: 'Asking Groceries…',
        agent: AgentAppearance(name: 'Alfred'),
        delegatedTo: AgentAppearance(
          name: 'Groceries',
          ink: AgentInk.green,
          avatar: AgentAvatar.pairLeft,
        ),
      ),
    );
    expect(find.text('Asking Groceries…'), findsNothing);
    await toThinking(tester);
    expect(find.text('Asking Groceries…'), findsOneWidget);
    expect(find.byType(AgentAvatarImage), findsOneWidget);
    reply.complete(http.Response(_oneSentenceReply, 200));
    await tester.pump();
    await tester.pump();
    expect(find.text('Asking Groceries…'), findsNothing);
  });

  testWidgets('Mute pauses listening without leaving; Unmute resumes', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await tester.tap(find.byTooltip('Mute'));
    await tester.pump();
    expect(voice.microphoneOpen, isFalse);
    expect(voice.active, isTrue);
    expect(ended, 0);
    await tester.tap(find.byTooltip('Unmute'));
    await tester.pump();
    channels.last.send(<String, Object?>{'type': 'ready'});
    await tester.pump();
    expect(phase(tester), 'Listening');
    expect(audio.started, 2);
  });

  testWidgets('tapping the shape while Speaking interrupts and listens again', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await toSpeaking(tester);
    expect(phase(tester), 'Speaking');
    await tester.tap(find.byKey(const ValueKey<String>('voice-shape-tap')));
    await tester.pump();
    await tester.pump();
    expect(audio.interrupted, greaterThan(0));
    expect(audio.started, 2, reason: 'the microphone reopens');
    channels.last.send(<String, Object?>{'type': 'ready'});
    await tester.pump();
    expect(phase(tester), 'Listening');
    expect(interruptions, <Map<String, Object?>>[
      <String, Object?>{'requestId': 'req-1', 'afterSentence': -1},
    ]);
  });

  testWidgets('tapping the shape while Thinking or Listening does nothing', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await tester.tap(find.byKey(const ValueKey<String>('voice-shape-tap')));
    await tester.pump();
    expect(phase(tester), 'Listening');
    await toThinking(tester);
    await tester.tap(find.byKey(const ValueKey<String>('voice-shape-tap')));
    await tester.pump();
    expect(phase(tester), 'Thinking');
    expect(interruptions, isEmpty);
    expect(audio.started, 1);
  });

  testWidgets('tapping End leaves Voice mode', (WidgetTester tester) async {
    await pumpScreen(tester);
    await tester.tap(find.byTooltip('End voice mode'));
    await tester.pump();
    expect(ended, 1);
    expect(voice.active, isFalse);
  });

  testWidgets('swiping down leaves Voice mode', (WidgetTester tester) async {
    await pumpScreen(tester);
    await tester.fling(
      find.byKey(const ValueKey<String>('voice-phase')),
      const Offset(0, 400),
      1500,
    );
    await tester.pump();
    expect(ended, 1);
    expect(voice.active, isFalse);
  });

  testWidgets('reduce motion keeps the shape static and marks phases', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester, reduceMotion: true);
    BuildContext context() => tester.element(find.byType(VoiceShape));
    expect(shape(tester).animatedIn(context()), isFalse);
    final Color listening = shape(tester).color;
    await toThinking(tester);
    expect(shape(tester).animatedIn(context()), isFalse);
    expect(phase(tester), 'Thinking');
    expect(tester.hasRunningAnimations, isFalse);
    expect(listening, AgentInk.plum.color);
  });

  testWidgets('a playback failure shows in the screen and stays open', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await toThinking(tester);
    reply.complete(http.Response('nope', 500));
    await tester.pump();
    await tester.pump();
    expect(
      find.text(
        'Alfred could not play the reply. Check the Thread for details.',
      ),
      findsOneWidget,
    );
    expect(voice.active, isTrue);
    expect(ended, 0);
    expect(phase(tester), 'Paused');
  });

  testWidgets('Mute while Speaking stays paused after the reply', (
    WidgetTester tester,
  ) async {
    await pumpScreen(tester);
    await toSpeaking(tester);
    await tester.tap(find.byTooltip('Mute'));
    await tester.pump();
    audio.playing!.complete();
    await tester.pump();
    await tester.pump();
    expect(phase(tester), 'Paused');
    expect(audio.started, 1);
  });
}
