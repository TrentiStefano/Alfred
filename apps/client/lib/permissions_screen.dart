import 'dart:async';

import 'package:material_ui/material_ui.dart';
import 'package:phosphor_icons/phosphor_icons.dart';

import 'alfred_theme.dart';
import 'approval_card.dart';
import 'profile_client.dart';
import 'ws_client.dart';
import 'ws_protocol.dart'
    show
        ActionPreference,
        ActionPreferenceMode,
        ActionPreferenceScope,
        EffectiveRuleEffect,
        EffectiveRuleSource,
        EffectiveRuleSummary,
        RuleChange,
        kRiskLevels;

/// Why Owner explicit Approval and Standing Approval never apply to a `read`
/// Tool.
const String _readNeverAsks = 'Read Tools never ask.';

/// Why the daemon refused a rule change, in words for the person who tried.
String _refusalText(String? code) => switch (code) {
  'rule_owner_only' => 'Only the Owner can change this rule.',
  'rule_unknown_tool' => 'Alfred no longer knows this Tool.',
  'rule_below_baseline' =>
    "You can't make a Tool less strict than the Owner's baseline.",
  'rule_not_allowed' => "The Owner hasn't allowed this change.",
  'rule_destructive_standing' => 'Destructive calls always ask.',
  'rule_read_tool' => _readNeverAsks,
  'rule_not_governed' => "These rules don't apply to this Tool.",
  _ => 'The rule could not be changed. Try again.',
};

/// The Permissions page: every Tool Alfred knows, grouped by its Module or
/// Connector, with the Approval rules in force. The Owner changes the rules
/// for every Profile here; a Profile sees what applies to its calls. Rule
/// changes from any device show live.
class PermissionsScreen extends StatefulWidget {
  const PermissionsScreen({
    super.key,
    required this.client,
    required this.profiles,
    required this.token,
    required this.owner,
    required this.onBack,
  });

  /// The live connection; the page reads the rules again when they change.
  final AlfredWsClient client;
  final ProfileClient profiles;
  final String token;
  final bool owner;
  final VoidCallback onBack;

  @override
  State<PermissionsScreen> createState() => _PermissionsScreenState();
}

class _PermissionsScreenState extends State<PermissionsScreen> {
  List<ToolRules>? _tools;
  List<ActionPreference> _preferences = const <ActionPreference>[];
  String? _loadError;
  bool _regrantNotice = false;
  int _loadedRevision = -1;
  int _request = 0;

  /// The rule changes this Profile may read, oldest first, once loaded.
  List<RuleChange>? _history;
  bool _historyError = false;
  int _historyRequest = 0;

  /// Tools with a change on its way to the daemon.
  final Set<String> _saving = <String>{};

  /// Individual action preference IDs with a change on its way to the daemon.
  final Set<String> _savingPrefs = <String>{};

  /// Connectors whose suggested levels are being accepted.
  final Set<String> _accepting = <String>{};

  @override
  void initState() {
    super.initState();
    widget.client.addListener(_onClientChanged);
    unawaited(_load());
  }

  @override
  void dispose() {
    widget.client.removeListener(_onClientChanged);
    super.dispose();
  }

  void _onClientChanged() {
    if (widget.client.rulesRevision != _loadedRevision) unawaited(_load());
  }

  Future<void> _load() async {
    final int request = ++_request;
    _loadedRevision = widget.client.rulesRevision;
    unawaited(_loadHistory());
    try {
      final PermissionsPage page = await widget.profiles.loadPermissionsPage(
        widget.token,
      );
      if (!mounted || request != _request) return;
      setState(() {
        _tools = page.tools;
        _preferences = page.preferences;
        _regrantNotice = page.regrantNotice;
        _loadError = null;
      });
    } catch (_) {
      if (!mounted || request != _request) return;
      setState(() => _loadError = 'The Approval rules could not be loaded.');
    }
  }

  Future<void> _dismissRegrantNotice() async {
    setState(() => _regrantNotice = false);
    try {
      await widget.profiles.dismissRegrantNotice(widget.token);
    } catch (_) {
      // Shown again on the next visit, where it can be dismissed once more.
    }
  }

  Future<void> _loadHistory() async {
    final int request = ++_historyRequest;
    try {
      final List<RuleChange> history = await widget.profiles.loadRuleHistory(
        widget.token,
      );
      if (!mounted || request != _historyRequest) return;
      setState(() {
        _history = history;
        _historyError = false;
      });
    } catch (_) {
      if (!mounted || request != _historyRequest) return;
      setState(() => _historyError = true);
    }
  }

  Future<void> _change(
    String tool,
    Map<String, Object?> change, {
    String? preferenceId,
  }) async {
    setState(() {
      _saving.add(tool);
      if (preferenceId != null) _savingPrefs.add(preferenceId);
    });
    try {
      final ({List<ActionPreference>? preferences, ToolRules tool}) result =
          await widget.profiles.changeRuleDetailed(
            widget.token,
            <String, Object?>{...change, 'tool': tool},
          );
      if (!mounted) return;
      setState(() {
        _tools = <ToolRules>[
          for (final ToolRules rules in _tools ?? const <ToolRules>[])
            rules.tool == tool ? result.tool : rules,
        ];
        if (result.preferences case final List<ActionPreference> prefs) {
          _preferences = prefs;
        }
      });
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_refusalText(error.code))));
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_refusalText(null))));
    } finally {
      if (mounted) {
        setState(() {
          _saving.remove(tool);
          if (preferenceId != null) _savingPrefs.remove(preferenceId);
        });
      }
    }
  }

  /// Sets the suggested levels of a Connector's unclassified Tools as baselines.
  Future<void> _acceptSuggestions(String connector) async {
    setState(() => _accepting.add(connector));
    try {
      final List<ToolRules> changed = await widget.profiles
          .acceptSuggestedLevels(widget.token, connector);
      if (!mounted) return;
      setState(() {
        _tools = <ToolRules>[
          for (final ToolRules rules in _tools ?? const <ToolRules>[])
            changed.firstWhere(
              (ToolRules updated) => updated.tool == rules.tool,
              orElse: () => rules,
            ),
        ];
      });
    } on ProfileRequestFailure catch (error) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_refusalText(error.code))));
    } catch (_) {
      if (!mounted) return;
      ScaffoldMessenger.of(context)
          .showSnackBar(SnackBar(content: Text(_refusalText(null))));
    } finally {
      if (mounted) setState(() => _accepting.remove(connector));
    }
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      key: const ValueKey<String>('permissions-page'),
      appBar: AppBar(
        leading: IconButton(
          tooltip: 'Back',
          icon: const Icon(PhosphorIconsLight.arrowLeft),
          onPressed: widget.onBack,
        ),
        title: const Text('Permissions'),
      ),
      body: Center(
        child: ConstrainedBox(
          constraints: const BoxConstraints(maxWidth: 720),
          child: _buildBody(context),
        ),
      ),
    );
  }

  Widget _buildBody(BuildContext context) {
    final List<ToolRules>? tools = _tools;
    if (tools == null) {
      return _loadError == null
          ? const Center(child: CircularProgressIndicator())
          : Center(
              child: Column(
                mainAxisSize: MainAxisSize.min,
                children: <Widget>[
                  Text(_loadError!),
                  const SizedBox(height: 12),
                  OutlinedButton(
                    onPressed: () => unawaited(_load()),
                    child: const Text('Retry'),
                  ),
                ],
              ),
            );
    }
    return ListView(
      padding: const EdgeInsets.all(16),
      children: <Widget>[
        if (_regrantNotice) ...<Widget>[
          RegrantNotice(onDismiss: () => unawaited(_dismissRegrantNotice())),
          const SizedBox(height: 12),
        ],
        Text(
          widget.owner
              ? "Choose which Tool calls run unasked, ask the calling Profile, or ask you. Changes apply to each Agent's next call."
              : 'Only the Owner can change the rules for every Profile. You can make a Tool stricter for your own calls, and grant your own Standing Approval where the Owner allows it.',
        ),
        const SizedBox(height: 8),
        for (final _ToolGroup group in _groups(tools)) ...<Widget>[
          Padding(
            padding: const EdgeInsets.only(top: 16, bottom: 8),
            child: Text(
              group.name,
              style: Theme.of(context).textTheme.titleMedium,
            ),
          ),
          if (widget.owner && group.suggestionCount > 0)
            Align(
              alignment: Alignment.centerLeft,
              child: Padding(
                padding: const EdgeInsets.only(bottom: 8),
                child: OutlinedButton(
                  key: ValueKey<String>('accept-suggestions-${group.name}'),
                  onPressed: _accepting.contains(group.name)
                      ? null
                      : () => unawaited(_acceptSuggestions(group.name)),
                  child: Text(
                    'Accept suggested levels (${group.suggestionCount})',
                  ),
                ),
              ),
            ),
          for (final ToolRules rules in group.tools)
            _ToolRulesCard(
              key: ValueKey<String>('tool-rules-${rules.tool}'),
              rules: rules,
              owner: widget.owner,
              saving: _saving.contains(rules.tool),
              onChange: (Map<String, Object?> change) =>
                  unawaited(_change(rules.tool, change)),
            ),
        ],
        _ActionPreferencesSection(
          preferences: _preferences,
          tools: <String, ToolRules>{
            for (final ToolRules rules in tools) rules.tool: rules,
          },
          savingPrefs: _savingPrefs,
          onChange: (String tool, String prefId, Map<String, Object?> change) =>
              unawaited(_change(tool, change, preferenceId: prefId)),
        ),
        _RuleHistory(
          history: _history,
          failed: _historyError,
          labels: <String, String>{
            for (final ToolRules rules in tools) rules.tool: rules.label,
          },
        ),
      ],
    );
  }
}

/// Names for the rule kinds this app knows; any other kind is shown by its
/// own name, so new kinds appear without a change here.
const Map<String, String> _ruleKindLabels = <String, String>{
  'risk_level': 'Risk level',
  'owner_explicit': 'Owner explicit Approval',
  'profile_risk_level': 'Own Risk level',
  'standing_allowed': 'Profiles may grant Standing Approval',
  'standing_approval': 'Standing Approval',
  'standing_unattended': 'Standing Approval in unattended runs',
  'action_preference': 'Action preference',
  'action_preference_unattended': 'Action preference in unattended runs',
  'shopping_list_automatic': 'Shopping List automatic mode',
};

String _ruleKindLabel(String kind) {
  final String? known = _ruleKindLabels[kind];
  if (known != null) return known;
  final String words = kind.replaceAll('_', ' ');
  return words.isEmpty ? kind : words[0].toUpperCase() + words.substring(1);
}

String _ruleValueText(Object? value) => switch (value) {
  null => 'default',
  true => 'on',
  false => 'off',
  'remember' => 'remember',
  'always_ask' => 'always ask',
  _ => '$value',
};

String _twoDigits(int value) => value.toString().padLeft(2, '0');

String _changeTime(String at) {
  final DateTime time = DateTime.parse(at).toLocal();
  return '${time.year}-${_twoDigits(time.month)}-${_twoDigits(time.day)} '
      '${_twoDigits(time.hour)}:${_twoDigits(time.minute)}';
}

/// The one-time notice that a Profile's per-list Shopping List Standing
/// Approval was removed when the Shopping List moved onto the shared rules.
/// Shown in the Shopping List and on the Permissions page until dismissed.
class RegrantNotice extends StatelessWidget {
  const RegrantNotice({
    super.key,
    required this.onDismiss,
    this.onOpenPermissions,
  });

  final VoidCallback onDismiss;

  /// Opens the Permissions page, where the Standing Approval is granted again.
  final VoidCallback? onOpenPermissions;

  @override
  Widget build(BuildContext context) => ClipRRect(
    key: const ValueKey<String>('regrant-notice'),
    borderRadius: BorderRadius.circular(AlfredRadii.card),
    child: MaterialBanner(
      content: const Text(
        'Your Standing Approval for one Shopping List was removed. Shopping List batches now follow the Permissions page, where you can grant Standing Approval for adding to a Shopping List again.',
      ),
      actions: <Widget>[
        if (onOpenPermissions case final VoidCallback open)
          TextButton(onPressed: open, child: const Text('Open Permissions')),
        TextButton(onPressed: onDismiss, child: const Text('Dismiss')),
      ],
    ),
  );
}

/// The rule-change history, newest first: who changed what, when, for which
/// Tool and Profile, and the old and new value. A rule change sends no
/// notification; this is where a Profile learns about it.
class _RuleHistory extends StatelessWidget {
  const _RuleHistory({
    required this.history,
    required this.failed,
    required this.labels,
  });

  final List<RuleChange>? history;
  final bool failed;

  /// Tool labels by Tool name, for the Tools Alfred lists.
  final Map<String, String> labels;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final List<RuleChange>? changes = history;
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(top: 24, bottom: 8),
          child: Text('Change history', style: text.titleMedium),
        ),
        Card(
          child: Padding(
            padding: const EdgeInsets.all(16),
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: <Widget>[
                if (changes == null)
                  Text(
                    failed
                        ? 'The change history could not be loaded.'
                        : 'Loading the change history…',
                  )
                else if (changes.isEmpty)
                  const Text('No rule changes yet.')
                else
                  for (final (int index, RuleChange change)
                      in changes.reversed.indexed) ...<Widget>[
                    if (index > 0) const SizedBox(height: 8),
                    Container(
                      key: ValueKey<String>('rule-change-${change.id}'),
                      width: double.infinity,
                      padding: const EdgeInsets.all(12),
                      decoration: AlfredDecorations.innerBlock(colors),
                      child: Column(
                        crossAxisAlignment: CrossAxisAlignment.start,
                        children: <Widget>[
                          Text(
                            '${labels[change.tool] ?? change.tool}: '
                            '${_ruleKindLabel(change.kind)}',
                            style: text.titleSmall,
                          ),
                          Text(
                            '${_ruleValueText(change.from)} → '
                            '${_ruleValueText(change.to)}',
                          ),
                          if (change.scope
                              case final ActionPreferenceScope scope)
                            Text(
                              formatActionScopeDetails(scope).join(' · '),
                              style: text.bodySmall,
                            ),
                          Text(
                            'For ${change.profile ?? 'every Profile'}'
                            ' · by ${change.actor ?? 'Alfred'}'
                            '${change.channel == 'voice' ? ' via Voice' : ''}'
                            ' · ${_changeTime(change.at)}',
                            style: text.bodySmall,
                          ),
                        ],
                      ),
                    ),
                  ],
              ],
            ),
          ),
        ),
      ],
    );
  }
}

class _ToolGroup {
  _ToolGroup(this.name);

  final String name;
  final List<ToolRules> tools = <ToolRules>[];

  /// How many of its Tools are unclassified and have a suggested level.
  int get suggestionCount => tools
      .where(
        (ToolRules rules) => rules.unclassified && rules.suggestedRisk != null,
      )
      .length;
}

/// Tools by their Module or Connector, in the daemon's order. Tools Alfred no
/// longer knows come last, together; a Tool the daemon doesn't install now
/// stays with its Connector.
List<_ToolGroup> _groups(List<ToolRules> tools) {
  final Map<String, _ToolGroup> groups = <String, _ToolGroup>{};
  final _ToolGroup unavailable = _ToolGroup('No longer available');
  for (final ToolRules rules in tools) {
    final ToolSource? source = rules.source;
    if (source == null) {
      unavailable.tools.add(rules);
    } else {
      groups.putIfAbsent(source.name, () => _ToolGroup(source.name));
      groups[source.name]!.tools.add(rules);
    }
  }
  return <_ToolGroup>[
    ...groups.values,
    if (unavailable.tools.isNotEmpty) unavailable,
  ];
}

/// Which of the Profile's Agents have a Tool, in words for the page.
String _agentsText(List<ToolAgent> agents) {
  final List<String> names = <String>[
    for (final ToolAgent agent in agents) agent.name,
  ];
  if (names.isEmpty) return 'None of your Agents has this Tool.';
  if (names.length == 1) return 'Available to ${names.single}';
  return 'Available to ${names.sublist(0, names.length - 1).join(', ')} and ${names.last}';
}

/// Why the rules don't apply to a Tool they never route, in words for the
/// page.
String _notGovernedText(ToolRules rules) =>
    rules.source?.name == 'Shopping List'
    ? "The Shopping List asks when a batch is added, so these rules don't apply to this Tool."
    : "Alfred doesn't ask before calls to this Tool, so these rules don't apply to it.";

/// One Tool's rules. Each rule is a row, so the Profile's own level and
/// Standing Approval can join the Owner's rules for every Profile.
class _ToolRulesCard extends StatelessWidget {
  const _ToolRulesCard({
    super.key,
    required this.rules,
    required this.owner,
    required this.saving,
    required this.onChange,
  });

  final ToolRules rules;
  final bool owner;
  final bool saving;
  final ValueChanged<Map<String, Object?>> onChange;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    final bool editable = owner && !saving && rules.governed;
    final String? builtIn = rules.builtInRisk;
    // Owner explicit and Standing Approval never apply where calls never
    // ask; one already on can still be turned off.
    final bool readTool =
        (rules.baseline ?? builtIn ?? rules.effectiveRisk) == 'read';
    final bool hasStandingSection =
        (owner && rules.standingApprovals.isNotEmpty) || rules.available;
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(child: Text(rules.label, style: text.titleSmall)),
                Flexible(
                  child: Wrap(
                    alignment: WrapAlignment.end,
                    spacing: 4,
                    children: <Widget>[
                      if (rules.unclassified)
                        const Chip(
                          label: Text('Unclassified'),
                          visualDensity: VisualDensity.compact,
                        ),
                      if (!rules.available)
                        Chip(
                          label: Text(
                            rules.unavailableReason == null
                                ? 'Not available'
                                : 'Unavailable',
                          ),
                          visualDensity: VisualDensity.compact,
                        ),
                    ],
                  ),
                ),
              ],
            ),
            const SizedBox(height: 4),
            Text(
              builtIn == null
                  ? 'Alfred no longer registers this Tool. Its rules are kept.'
                  : 'Built-in Risk level: $builtIn',
              style: text.bodySmall,
            ),
            if (rules.unavailableReason case final String reason)
              Text(reason, style: text.bodySmall),
            if (rules.unclassified)
              Text(
                rules.suggestedRisk == null
                    ? 'Destructive until you set a Risk level.'
                    : 'Suggested: ${rules.suggestedRisk}',
                style: text.bodySmall,
              ),
            if (rules.available)
              Text(_agentsText(rules.agents), style: text.bodySmall),
            if (!rules.governed)
              Text(_notGovernedText(rules), style: text.bodySmall),
            const SizedBox(height: 12),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: AlfredDecorations.innerBlock(colors),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  _RuleRow(
                    label: 'Risk level for every Profile',
                    stacked: true,
                    control: Wrap(
                      crossAxisAlignment: WrapCrossAlignment.center,
                      spacing: 8,
                      children: <Widget>[
                        DropdownButton<String>(
                          borderRadius: BorderRadius.circular(
                            AlfredRadii.control,
                          ),
                          value:
                              rules.baseline ?? builtIn ?? rules.effectiveRisk,
                          items: <DropdownMenuItem<String>>[
                            for (final String level in kRiskLevels)
                              DropdownMenuItem<String>(
                                value: level,
                                child: Text(level),
                              ),
                          ],
                          onChanged: editable
                              ? (String? level) {
                                  if (level != null &&
                                      level != rules.baseline) {
                                    onChange(<String, Object?>{
                                      'kind': 'risk_level',
                                      'risk': level,
                                    });
                                  }
                                }
                              : null,
                        ),
                        if (owner && rules.baseline != null)
                          TextButton(
                            onPressed: editable
                                ? () => onChange(<String, Object?>{
                                    'kind': 'risk_level',
                                    'risk': null,
                                  })
                                : null,
                            child: const Text('Reset to built-in'),
                          ),
                      ],
                    ),
                  ),
                  _RuleRow(
                    label: 'Owner explicit Approval',
                    detail: owner && readTool
                        ? _readNeverAsks
                        : 'Every call to this Tool asks the Owner.',
                    control: Switch(
                      key: ValueKey<String>('owner-explicit-${rules.tool}'),
                      value: rules.ownerExplicit,
                      onChanged: editable && (!readTool || rules.ownerExplicit)
                          ? (bool required) => onChange(<String, Object?>{
                              'kind': 'owner_explicit',
                              'required': required,
                            })
                          : null,
                    ),
                  ),
                  if (owner)
                    for (final ProfileRisk level in rules.profileRisks)
                      Text(
                        'Stricter for ${level.profile}: ${level.risk}',
                        style: text.bodySmall,
                      ),
                  if (!owner && rules.available)
                    _OwnRiskRow(
                      rules: rules,
                      saving: saving,
                      onChange: onChange,
                    ),
                  if (owner)
                    _RuleRow(
                      label: 'Profiles may grant Standing Approval',
                      detail: readTool ? _readNeverAsks : "Where on, a Profile can let its Agents' write calls to this Tool run without asking it.",
                      control: Semantics(
                        label:
                            'Profiles may grant Standing Approval for ${rules.label}',
                        child: Switch(
                          key: ValueKey<String>(
                            'standing-allowed-${rules.tool}',
                          ),
                          value: rules.standingAllowed,
                          onChanged:
                              editable && (!readTool || rules.standingAllowed)
                              ? (bool allowed) => onChange(<String, Object?>{
                                  'kind': 'standing_allowed',
                                  'allowed': allowed,
                                })
                              : null,
                        ),
                      ),
                    ),
                ],
              ),
            ),
            if (hasStandingSection) ...<Widget>[
              const SizedBox(height: 8),
              Container(
                width: double.infinity,
                padding: const EdgeInsets.all(12),
                decoration: AlfredDecorations.innerBlock(colors),
                child: Column(
                  crossAxisAlignment: CrossAxisAlignment.start,
                  children: <Widget>[
                    if (owner)
                      for (final String profile in rules.standingApprovals)
                        _RuleRow(
                          label: profile,
                          detail: rules.standingAllowed
                              ? 'Has a Standing Approval for this Tool.'
                              : 'Has a Standing Approval for this Tool, not applied while Profiles may not grant one.',
                          control: TextButton(
                            key: ValueKey<String>(
                              'revoke-standing-${rules.tool}-$profile',
                            ),
                            onPressed: saving || !rules.governed
                                ? null
                                : () => onChange(<String, Object?>{
                                    'kind': 'standing_approval',
                                    'profile': profile,
                                    'granted': false,
                                  }),
                            child: const Text('Revoke'),
                          ),
                        ),
                    if (rules.available)
                      _OwnStandingRow(
                        rules: rules,
                        saving: saving,
                        onChange: onChange,
                      ),
                  ],
                ),
              ),
            ],
            const SizedBox(height: 8),
            Text(
              owner
                  ? 'Applies now: ${rules.effectiveRisk}'
                  : 'Applies to your calls: ${rules.effectiveRisk}',
              style: text.bodySmall,
            ),
            if (_toolEffectiveRule(rules)
                case final EffectiveRuleSummary summary) ...<Widget>[
              const SizedBox(height: 2),
              Text(
                'Effective rule: ${effectiveRuleDescription(summary)} · '
                '${effectiveRuleSourceLabel(summary.source)}',
                style: text.bodySmall,
              ),
            ],
          ],
        ),
      ),
    );
  }
}

EffectiveRuleSummary? _toolEffectiveRule(ToolRules rules) {
  if (!rules.governed) return null;
  final String risk = rules.effectiveRisk;
  final String base = rules.baseline ?? rules.builtInRisk ?? 'destructive';
  final bool raised =
      rules.ownRisk != null &&
      kRiskLevels.indexOf(rules.ownRisk!) > kRiskLevels.indexOf(base);
  final EffectiveRuleSource riskSource = raised
      ? EffectiveRuleSource.profileRisk
      : EffectiveRuleSource.ownerBaseline;
  if (risk == 'read') {
    return EffectiveRuleSummary(
      effect: EffectiveRuleEffect.allow,
      risk: risk,
      source: riskSource,
      passwordRequired: false,
    );
  }
  if (rules.ownerExplicit) {
    return EffectiveRuleSummary(
      effect: EffectiveRuleEffect.askOwner,
      risk: risk,
      source: EffectiveRuleSource.ownerExplicit,
      passwordRequired: risk == 'destructive',
    );
  }
  if (risk == 'destructive') {
    return EffectiveRuleSummary(
      effect: EffectiveRuleEffect.ask,
      risk: risk,
      source: riskSource,
      passwordRequired: true,
    );
  }
  if (rules.standingAllowed && rules.standingApproval) {
    return const EffectiveRuleSummary(
      effect: EffectiveRuleEffect.allow,
      risk: 'write',
      source: EffectiveRuleSource.broaderStanding,
      passwordRequired: false,
    );
  }
  return EffectiveRuleSummary(
    effect: EffectiveRuleEffect.ask,
    risk: risk,
    source: riskSource,
    passwordRequired: false,
  );
}

class _ActionPreferencesSection extends StatelessWidget {
  const _ActionPreferencesSection({
    required this.preferences,
    required this.tools,
    required this.savingPrefs,
    required this.onChange,
  });

  final List<ActionPreference> preferences;
  final Map<String, ToolRules> tools;
  final Set<String> savingPrefs;
  final void Function(String tool, String prefId, Map<String, Object?> change)
  onChange;

  @override
  Widget build(BuildContext context) {
    final ColorScheme colors = Theme.of(context).colorScheme;
    final TextTheme text = Theme.of(context).textTheme;
    return Column(
      key: const ValueKey<String>('action-preferences-section'),
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        Padding(
          padding: const EdgeInsets.only(top: 24, bottom: 8),
          child: Text('Individual action preferences', style: text.titleMedium),
        ),
        if (preferences.isEmpty)
          const Card(
            child: Padding(
              padding: EdgeInsets.all(16),
              child: Text('No saved individual action preferences yet.'),
            ),
          )
        else
          for (final ActionPreference pref in preferences)
            _ActionPreferenceCard(
              key: ValueKey<String>('action-preference-${pref.id}'),
              preference: pref,
              toolRules: tools[pref.scope.tool],
              saving: savingPrefs.contains(pref.id),
              colors: colors,
              text: text,
              onChange: (Map<String, Object?> change) =>
                  onChange(pref.scope.tool, pref.id, change),
            ),
      ],
    );
  }
}

class _ActionPreferenceCard extends StatelessWidget {
  const _ActionPreferenceCard({
    super.key,
    required this.preference,
    required this.toolRules,
    required this.saving,
    required this.colors,
    required this.text,
    required this.onChange,
  });

  final ActionPreference preference;
  final ToolRules? toolRules;
  final bool saving;
  final ColorScheme colors;
  final TextTheme text;
  final ValueChanged<Map<String, Object?>> onChange;

  @override
  Widget build(BuildContext context) {
    final bool canRemember =
        preference.own &&
        toolRules != null &&
        toolRules!.governed &&
        toolRules!.standingAllowed &&
        !toolRules!.ownerExplicit &&
        toolRules!.effectiveRisk == 'write';
    final String modeLabel = preference.expired
        ? 'Expired'
        : preference.mode == ActionPreferenceMode.alwaysAsk
        ? 'Always ask'
        : 'Remembered';
    return Card(
      margin: const EdgeInsets.only(bottom: 12),
      child: Padding(
        padding: const EdgeInsets.all(16),
        child: Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: <Widget>[
            Row(
              children: <Widget>[
                Expanded(
                  child: Text(
                    preference.scope.toolLabel,
                    style: text.titleSmall,
                  ),
                ),
                Chip(
                  label: Text(modeLabel),
                  visualDensity: VisualDensity.compact,
                ),
              ],
            ),
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: AlfredDecorations.innerBlock(colors),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text('Profile: ${preference.profile}', style: text.bodySmall),
                  for (final String line in formatActionScopeDetails(
                    preference.scope,
                  ))
                    Text(line, style: text.bodySmall),
                  if (preference.expiresAt case final String expiresAt)
                    Text(
                      preference.expired
                          ? 'Expired: ${_changeTime(expiresAt)}'
                          : 'Expires: ${_changeTime(expiresAt)}',
                      style: text.bodySmall,
                    ),
                ],
              ),
            ),
            const SizedBox(height: 8),
            Container(
              width: double.infinity,
              padding: const EdgeInsets.all(12),
              decoration: AlfredDecorations.innerBlock(colors),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: <Widget>[
                  Text(
                    'Effective rule: ${effectiveRuleDescription(preference.effectiveRule)} · '
                    '${effectiveRuleSourceLabel(preference.effectiveRule.source)}',
                    style: text.bodySmall,
                  ),
                  const SizedBox(height: 2),
                  Text(
                    'If reset to Use default: ${effectiveRuleDescription(preference.defaultRule)} · '
                    '${effectiveRuleSourceLabel(preference.defaultRule.source)}',
                    style: text.bodySmall,
                  ),
                ],
              ),
            ),
            if (preference.own &&
                preference.mode == ActionPreferenceMode.remember &&
                !preference.expired) ...<Widget>[
              const SizedBox(height: 8),
              _RuleRow(
                label: 'Also in unattended runs',
                detail: 'Applies in Triggers and Follow-ups for this exact action. Excluded by default.',
                control: Switch(
                  key: ValueKey<String>('pref-unattended-${preference.id}'),
                  value: preference.unattended,
                  onChanged: saving
                      ? null
                      : (bool allowed) => onChange(<String, Object?>{
                          'kind': 'action_preference_unattended',
                          'preferenceId': preference.id,
                          'allowed': allowed,
                        }),
                ),
              ),
            ],
            const SizedBox(height: 8),
            Wrap(
              spacing: 8,
              runSpacing: 8,
              children: <Widget>[
                if (preference.own &&
                    preference.mode == ActionPreferenceMode.remember)
                  OutlinedButton(
                    key: ValueKey<String>(
                      'pref-switch-always-ask-${preference.id}',
                    ),
                    onPressed: saving
                        ? null
                        : () => onChange(<String, Object?>{
                            'kind': 'action_preference',
                            'preferenceId': preference.id,
                            'choice': 'always_ask',
                          }),
                    child: const Text('Always ask'),
                  ),
                if (preference.own &&
                    preference.mode == ActionPreferenceMode.alwaysAsk &&
                    canRemember)
                  OutlinedButton(
                    key: ValueKey<String>(
                      'pref-switch-remember-${preference.id}',
                    ),
                    onPressed: saving
                        ? null
                        : () => onChange(<String, Object?>{
                            'kind': 'action_preference',
                            'preferenceId': preference.id,
                            'choice': 'remember',
                          }),
                    child: const Text('Remember'),
                  ),
                TextButton(
                  key: ValueKey<String>(
                    preference.own
                        ? 'pref-use-default-${preference.id}'
                        : 'pref-revoke-${preference.id}',
                  ),
                  onPressed: saving
                      ? null
                      : () => onChange(<String, Object?>{
                          'kind': 'action_preference',
                          'preferenceId': preference.id,
                          if (!preference.own) 'profile': preference.profile,
                          'choice': 'use_default',
                        }),
                  child: Text(preference.own ? 'Use default' : 'Revoke'),
                ),
              ],
            ),
          ],
        ),
      ),
    );
  }
}

/// A Profile's own Risk level for a Tool: stricter than the level for every
/// Profile or not set. Lower levels are shown but can't be chosen, with the
/// reason.
class _OwnRiskRow extends StatelessWidget {
  const _OwnRiskRow({
    required this.rules,
    required this.saving,
    required this.onChange,
  });

  final ToolRules rules;
  final bool saving;
  final ValueChanged<Map<String, Object?>> onChange;

  @override
  Widget build(BuildContext context) {
    final String floor = rules.baseline ?? rules.builtInRisk ?? 'destructive';
    final int floorIndex = kRiskLevels.indexOf(floor);
    final String? own = rules.ownRisk;
    final bool locked = saving || !rules.governed;
    final String shown = own != null && kRiskLevels.indexOf(own) > floorIndex
        ? own
        : floor;
    return _RuleRow(
      label: 'Your Risk level',
      detail: floorIndex > 0
          ? "Lower levels aren't available: the level for every Profile is $floor."
          : 'Make this Tool stricter for your own calls.',
      stacked: true,
      control: Wrap(
        crossAxisAlignment: WrapCrossAlignment.center,
        spacing: 8,
        children: <Widget>[
          DropdownButton<String>(
            key: const ValueKey<String>('own-risk'),
            borderRadius: BorderRadius.circular(AlfredRadii.control),
            value: shown,
            items: <DropdownMenuItem<String>>[
              for (final String level in kRiskLevels)
                DropdownMenuItem<String>(
                  value: level,
                  enabled: kRiskLevels.indexOf(level) >= floorIndex,
                  child: Text(level),
                ),
            ],
            onChanged: locked
                ? null
                : (String? level) {
                    if (level != null && level != shown) {
                      onChange(<String, Object?>{
                        'kind': 'profile_risk_level',
                        'risk': level,
                      });
                    }
                  },
          ),
          if (own != null)
            TextButton(
              onPressed: locked
                  ? null
                  : () => onChange(<String, Object?>{
                      'kind': 'profile_risk_level',
                      'risk': null,
                    }),
              child: const Text('Use the level for every Profile'),
            ),
        ],
      ),
    );
  }
}

/// Why the signed-in Profile can't grant its own Standing Approval for a Tool,
/// or null when it can.
String? _standingUnavailable(ToolRules rules) {
  if (!rules.governed) return "These rules don't apply to this Tool.";
  if (rules.effectiveRisk == 'destructive') {
    return 'Destructive calls always ask.';
  }
  if (rules.effectiveRisk == 'read') return _readNeverAsks;
  if (!rules.standingAllowed) {
    return "The Owner hasn't allowed Standing Approval for this Tool.";
  }
  return null;
}

/// Why a Standing Approval the signed-in Profile holds doesn't apply now, or
/// null when it applies.
String? _standingNotApplied(ToolRules rules) {
  if (!rules.standingApproval) return null;
  if (!rules.standingAllowed) {
    return 'Not applied: the Owner turned off Standing Approval for this Tool.';
  }
  if (rules.ownerExplicit) {
    return 'Not applied: every call to this Tool asks the Owner.';
  }
  if (rules.effectiveRisk == 'destructive') {
    return 'Not applied: destructive calls always ask.';
  }
  if (rules.effectiveRisk == 'read') {
    return 'Not applied: read Tools never ask.';
  }
  return null;
}

/// The signed-in Profile's own Standing Approval for a Tool. Where it can't be
/// granted, the row says why; one already granted can always be revoked, and
/// says so when the rules in force don't apply it.
class _OwnStandingRow extends StatelessWidget {
  const _OwnStandingRow({
    required this.rules,
    required this.saving,
    required this.onChange,
  });

  final ToolRules rules;
  final bool saving;
  final ValueChanged<Map<String, Object?>> onChange;

  @override
  Widget build(BuildContext context) {
    final String? unavailable = _standingUnavailable(rules);
    final bool changeable =
        !saving && (unavailable == null || rules.standingApproval);
    final bool unattendedChangeable =
        !saving && (unavailable == null || rules.standingUnattended);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: <Widget>[
        _RuleRow(
          label: 'Your Standing Approval',
          detail:
              _standingNotApplied(rules) ??
              unavailable ??
              "Your Agents' write calls to this Tool run without asking you.",
          control: Semantics(
            label: 'Your Standing Approval for ${rules.label}',
            child: Switch(
              key: ValueKey<String>('standing-approval-${rules.tool}'),
              value: rules.standingApproval,
              onChanged: changeable
                  ? (bool granted) => onChange(<String, Object?>{
                      'kind': 'standing_approval',
                      'granted': granted,
                    })
                  : null,
            ),
          ),
        ),
        if (rules.standingApproval) ...<Widget>[
          const SizedBox(height: 8),
          _RuleRow(
            label: 'Also in unattended runs',
            detail: 'Applies in Triggers and Follow-ups too. Destructive calls always ask.',
            control: Semantics(
              label: 'Also in unattended runs for ${rules.label}',
              child: Switch(
                key: ValueKey<String>('standing-unattended-${rules.tool}'),
                value: rules.standingUnattended,
                onChanged: unattendedChangeable
                    ? (bool allowed) => onChange(<String, Object?>{
                        'kind': 'standing_unattended',
                        'allowed': allowed,
                      })
                    : null,
              ),
            ),
          ),
        ],
      ],
    );
  }
}

class _RuleRow extends StatelessWidget {
  const _RuleRow({
    required this.label,
    required this.control,
    this.detail,
    this.stacked = false,
  });

  final String label;
  final String? detail;
  final Widget control;

  /// Puts the control under its label, for controls too wide to sit beside it
  /// on a phone.
  final bool stacked;

  @override
  Widget build(BuildContext context) {
    final Widget labels = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: <Widget>[
        Text(label),
        if (detail != null)
          Text(detail!, style: Theme.of(context).textTheme.bodySmall),
      ],
    );
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 4),
      child: stacked
          ? Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: <Widget>[labels, control],
            )
          : Row(
              children: <Widget>[
                Expanded(child: labels),
                const SizedBox(width: 12),
                control,
              ],
            ),
    );
  }
}
