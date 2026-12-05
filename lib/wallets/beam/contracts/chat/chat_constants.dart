/*
 * This file is part of Campfire for BEAM, a fork of Stack Wallet.
 *
 * Copyright (c) 2026 vsnation
 * All Rights Reserved.
 * The code is distributed under GPLv3 license, see LICENSE file for details.
 *
 */

/// Fixed facts about the Beam PWA chat contract on mainnet (`contracts/chat`):
/// @names and chat groups; messages go wallet to wallet over SBBS, signed by
/// the key registered here. Deployed and checked on mainnet on 2026-12-05.
///
/// The web wallet (`pwa/src/lib/shaders.js`, `pwa/src/lib/chat.js`) ships
/// the same app shader; its build refuses to run unless this file pins the
/// same SHA-256 and size.
library;

import '../common/pinned_shader.dart';

/// Deployed at height 4,154,536. Registering a name locks LP tokens of the
/// BEAM/NPH pool (asset 60) here for good; nothing can unlock them.
const kChatContractId =
    'e556bf67566cd248991069d38319e749288203a10faffaaffc6e923f3e93c5fc';

/// The shader ID of the contract shader (`contracts/chat/contract.wasm`).
const kChatShaderId =
    'c015e3e5db4543eb235ff1afdd2084fe0da3b27e82e0dd8002acd9986122d3e2';

/// The height the contract was deployed at.
const kChatDeployHeight = 4154536;

/// The app shader (`contracts/chat/app.wasm`).
const kChatAppShaderName = 'chat_app.wasm';
const kChatAppShaderSha256 =
    'a2614a343e9ba5129c4ab83d3c8b8fd316b9ca085ff5216a71e574faff354838';
const kChatAppShaderSize = 45043;

/// The pinned chat app shader, read from [source].
PinnedShader chatAppShader(ShaderSource source) => PinnedShader(
  name: kChatAppShaderName,
  sha256: kChatAppShaderSha256,
  size: kChatAppShaderSize,
  source: source,
);
