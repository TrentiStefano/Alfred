import 'dart:convert';

import 'package:flutter_secure_storage/flutter_secure_storage.dart';
import 'package:http/http.dart' as http;

import 'agent_appearance.dart';

abstract interface class ProfileSessionStorage {
  Future<String?> read(String key);
  Future<void> write(String key, String? token);
}

class SecureProfileSessionStorage implements ProfileSessionStorage {
  const SecureProfileSessionStorage();

  static const FlutterSecureStorage _storage = FlutterSecureStorage(
    mOptions: MacOsOptions(usesDataProtectionKeychain: false),
  );

  @override
  Future<String?> read(String key) => _storage.read(key: key);

  @override
  Future<void> write(String key, String? token) => token == null
      ? _storage.delete(key: key)
      : _storage.write(key: key, value: token);
}

class AlfredProfile {
  const AlfredProfile(this.username, this.owner, this.passwordChangeRequired);

  factory AlfredProfile.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return AlfredProfile(
      data['username'] as String,
      data['owner'] as bool,
      data['passwordChangeRequired'] as bool,
    );
  }

  final String username;
  final bool owner;
  final bool passwordChangeRequired;
}

class ProfileSession {
  const ProfileSession(this.token, this.profile);

  factory ProfileSession.fromJson(Object? value) {
    final Map<String, Object?> data = value as Map<String, Object?>;
    return ProfileSession(
      data['token'] as String,
      AlfredProfile.fromJson(data['profile']),
    );
  }

  final String token;
  final AlfredProfile profile;
}

class ProfileRequestFailure implements Exception {
  const ProfileRequestFailure(this.status);
  final int status;
}

class ProfileClient {
  ProfileClient(this.baseUri, this.httpClient);

  static const String _appearancePath = '/auth/agents/main/appearance';

  final Uri baseUri;
  final http.Client httpClient;
  String get storageKey => 'alfred-profile-${baseUri.origin}';

  Future<ProfileSession> restore(String token) async {
    final Object? result = await _request('/auth/session', token: token);
    return ProfileSession(token, AlfredProfile.fromJson(result));
  }

  Future<ProfileSession> signIn(String username, String password) async =>
      ProfileSession.fromJson(
        await _request(
          '/auth/sign-in',
          body: <String, String>{'username': username, 'password': password},
        ),
      );

  Future<void> signOut(String token) async {
    await _request('/auth/sign-out', token: token, body: <String, String>{});
  }

  Future<ProfileSession> changePassword(String token, String password) async =>
      ProfileSession.fromJson(
        await _request(
          '/auth/password',
          token: token,
          body: <String, String>{'password': password},
        ),
      );

  Future<List<AlfredProfile>> profiles(String token) async {
    final Object? result = await _request('/auth/profiles', token: token);
    return (result as List<Object?>).map(AlfredProfile.fromJson).toList();
  }

  Future<Map<String, Object?>> shoppingListSettings(String token) async =>
      (await _request('/auth/shopping-list/settings', token: token))
          as Map<String, Object?>;

  Future<Map<String, Object?>> updateShoppingListSettings(
    String token, {
    required bool enabled,
    String? username,
    String? access,
  }) async {
    final Map<String, Object?> body = <String, Object?>{'enabled': enabled};
    if (username != null) body['username'] = username;
    if (access != null) body['access'] = access;
    return (await _request(
      '/auth/shopping-list/settings',
      token: token,
      body: body,
    )) as Map<String, Object?>;
  }

  Future<AgentAppearance?> loadAgentAppearance(String token) async {
    final Object? result = await _request(_appearancePath, token: token);
    return result == null ? null : AgentAppearance.fromJson(result);
  }

  Future<AgentAppearance> saveAgentAppearance(
    String token,
    AgentAppearance appearance,
  ) async {
    try {
      return AgentAppearance.fromJson(
        await _request(
          _appearancePath,
          token: token,
          body: appearance.toJson(),
        ),
      );
    } on ProfileRequestFailure catch (error) {
      if (error.status == 409) throw const DuplicateAgentName();
      rethrow;
    }
  }

  Future<void> saveProfile(
    String token,
    String username,
    String password, {
    required bool reset,
  }) async {
    await _request(
      reset ? '/auth/reset' : '/auth/profiles',
      token: token,
      body: <String, String>{'username': username, 'password': password},
    );
  }

  Future<Object?> _request(
    String path, {
    String? token,
    Map<String, Object?>? body,
  }) async {
    final Uri uri = baseUri.resolve(path);
    final Map<String, String> headers = <String, String>{
      if (token != null) 'authorization': 'Bearer $token',
      if (body != null) 'content-type': 'application/json',
    };
    final http.Request request =
        http.Request(body == null ? 'GET' : 'POST', uri)
          ..followRedirects = false
          ..headers.addAll(headers);
    if (body != null) request.body = jsonEncode(body);
    final http.Response response = await httpClient
        .send(request)
        .then(http.Response.fromStream)
        .timeout(const Duration(seconds: 10));
    if (response.statusCode != 200) {
      throw ProfileRequestFailure(response.statusCode);
    }
    return jsonDecode(response.body);
  }
}
