import 'package:flutter_svg/flutter_svg.dart';
import 'package:material_ui/material_ui.dart';

enum AgentAvatar {
  solo('Solo', 'solo'),
  pairLeft('Pair left', 'pair-left'),
  pairRight('Pair right', 'pair-right');

  const AgentAvatar(this.label, this.assetName);

  final String label;
  final String assetName;
}

enum AgentInk {
  black('Black', Color(0xff000000)),
  blue('Blue', Color(0xff24638a)),
  green('Green', Color(0xff336c42)),
  plum('Plum', Color(0xff794b80)),
  rust('Rust', Color(0xff983f34)),
  ochre('Ochre', Color(0xff8a5706));

  const AgentInk(this.label, this.color);

  final String label;
  final Color color;
}

class AgentAppearance {
  const AgentAppearance({
    required this.name,
    this.avatar = AgentAvatar.solo,
    this.ink = AgentInk.black,
  });

  factory AgentAppearance.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return AgentAppearance(
      name: data['name'] as String,
      avatar: AgentAvatar.values.firstWhere(
        (AgentAvatar avatar) => avatar.assetName == data['avatarId'],
      ),
      ink: AgentInk.values.byName(data['ink'] as String),
    );
  }

  final String name;
  final AgentAvatar avatar;
  final AgentInk ink;

  Map<String, String> toJson() => <String, String>{
    'name': name,
    'avatarId': avatar.assetName,
    'ink': ink.name,
  };
}

class DuplicateAgentName implements Exception {
  const DuplicateAgentName();
}

/// Returns the appearance accepted by the daemon.
typedef SaveAgentAppearance = Future<AgentAppearance> Function(
  AgentAppearance appearance,
);

class AgentAvatarImage extends StatelessWidget {
  const AgentAvatarImage({
    super.key,
    this.avatar = AgentAvatar.solo,
    this.ink = AgentInk.black,
    required this.size,
  });

  final AgentAvatar avatar;
  final AgentInk ink;
  final double size;

  @override
  Widget build(BuildContext context) => SizedBox.square(
    dimension: size,
    child: DecoratedBox(
      decoration: BoxDecoration(
        color: Theme.of(context).brightness == Brightness.dark
            ? const Color(0xffe6e9f0)
            : null,
        borderRadius: BorderRadius.circular(4),
      ),
      child: SvgPicture.asset(
        'assets/avatars/${avatar.assetName}.svg',
        colorMapper: _AvatarInk(ink),
        excludeFromSemantics: true,
      ),
    ),
  );
}

class _AvatarInk extends ColorMapper {
  const _AvatarInk(this.ink);

  final AgentInk ink;

  @override
  Color substitute(
    String? id,
    String elementName,
    String attributeName,
    Color color,
  ) => color == const Color(0xff000000) ? ink.color : color;

  @override
  bool operator ==(Object other) => other is _AvatarInk && other.ink == ink;

  @override
  int get hashCode => ink.hashCode;
}
