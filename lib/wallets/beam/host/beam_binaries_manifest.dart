/*
 * This file is part of Campfire for BEAM, a fork of Stack Wallet.
 *
 * Copyright (c) 2026 vsnation
 * All Rights Reserved.
 * The code is distributed under GPLv3 license, see LICENSE file for details.
 *
 */

/// Pinned SHA-256 of every BEAM binary Campfire ships, keyed by `<os>-<arch>`
/// (see `BeamBinaries.currentPlatform`) and then by binary name without
/// extension (`beam-wallet`, `wallet-api`, `beam-node`).
///
/// These are the Campfire builds from `scripts/beam/core` (tag
/// `beam-7.5.14548`, version 7.5.14548, `the project notes`): wallet-api
/// and beam-node listen on 127.0.0.1 only, and wallet-api accepts
/// `--privileged_shader_sha256`. `BeamBinaries` hashes a binary before every
/// launch and refuses anything not pinned. Nothing is downloaded or updated
/// at runtime; changing a binary means changing this file in a reviewed
/// commit, together with `scripts/beam/core/manifest.json`.
/// Whether the pinned cores take `--proxy` / `--proxy_addr` (SOCKS5, for
/// Tor) in wallet-api and route the node's peers through it. Stock
/// wallet-api has no proxy option (only beam-wallet does); Campfire's patch
/// adds it. False until every pin below is a build with that patch: with Tor
/// on, a core without it is never started (fail closed).
const bool kBeamCoreSupportsSocks = false;

const Map<String, Map<String, String>> kBeamBinaryManifest = {
  'macos-arm64': {
    'beam-wallet':
        '5b1abda5be30bf8da5bfa76569b9c6c3da63b3f3ce37138a913acfdf4bbfec68',
    'wallet-api':
        '57d129ac50e66774d65af6ff01400c0fa19251ef4beb746705a392d8bb4cee7e',
    'beam-node':
        '0c958fcb53cd55187f3563f1e4eb1c725092a7372fe4f2afab8716d65cafc4d2',
  },
  'linux-arm64': {
    'beam-wallet':
        '0764e74f50aac74302c420c9b7378703084d24fd398f3c241580bc87ec5008bc',
    'wallet-api':
        'f13a9fbb187f2124ad4ef542d62c669665344cec66c17a79b25eaad2b0c6989c',
    'beam-node':
        'e8afb073af8406fa7ebb361275da19177d642c6d310249cec412b38506194196',
  },
  'linux-x86_64': {
    'beam-wallet':
        '5f884c7f2b323cd7072cbd23e853385e93e76d45c3a526802854a230ab8edac5',
    'wallet-api':
        'ec7a16c94f9d95993e3359da2057d5c718642a6ec5fa1a4038d9b73b32c584a4',
    'beam-node':
        '1cb168c36250281dbc56c6b1fd824c2a9523d827ac14c627d793319b705c475d',
  },
  'windows-x86_64': {
    'beam-wallet':
        '08fcd4c820b4a9f5e3883ab98e23631d9c633d51cfb413796cf04524fd062350',
    'wallet-api':
        '58f6bfb1855b4abea54e09715d8f196fcd05ab76bffa3e4b20071859cbb2fd71',
    'beam-node':
        'e81cdf7efad121bbc91c4a57343c53d89aa0842b35f28ddd584b03c00d833b1f',
  },
  // Android: beam-wallet (create/restore) and wallet-api; phones never run
  // the private node. Packaged as jniLibs/<abi>/libbeam_wallet.so and
  // libbeam_wallet_api.so and run from nativeLibraryDir
  // (scripts/beam/core/android/build_wallet_api.sh, the project notes).
  'android-arm64': {
    'beam-wallet':
        'fd2594f6978a6a1c93a5994df6e3178b537f328dea9456cb78ed81351cd1c14c',
    'wallet-api':
        'ac00d9006a0086de0a211214e23f1b702cd4617b99b06ac544e5a322dc42647f',
  },
  'android-x86_64': {
    'beam-wallet':
        '84e1dbccb4749513ae96812f3fdcfd12e3165486f672fdaa028f5ad22ff85bfb',
    'wallet-api':
        '3f730dd8c84ddbeee675b71c61a0c859b64897ee60bb998742ff2f98c450f29e',
  },
};

/// Development-only pins, accepted solely when `BEAM_BIN_DIR` is set: the
/// stock-bind HF6 binaries BEAM Light Wallet ships (tag `beam-7.5.14493`,
/// reporting 7.5.1). They listen on 0.0.0.0 and know no
/// `--privileged_shader_sha256`, so a wallet on them cannot claim BANS
/// payments. An installed app never sets `BEAM_BIN_DIR`, so it never runs
/// these.
const Map<String, Map<String, String>> kBeamDevBinaryManifest = {
  'macos-arm64': {
    'beam-wallet':
        'c694187b4b5e00afb30d2106a2bfd4303462af37f8764afee7c28abfdc1adebb',
    'wallet-api':
        '46856bebcef045173fbe39c7c75efc34b74f80fb1e02761fb977b5bf6453c82e',
    'beam-node':
        'd5aadc3f3758f1ff9bd433915c08d0e81c9388b11b84ec94d0f7eade2adb5a57',
  },
};

/// App shaders the Campfire wallet-api may run at privilege 1. BANS needs it
/// to find and claim payments sent to the user's names (`get_PkEx`,
/// `get_BlindSk`); every other shader, including any dApp's, stays at 0.
/// Must equal `kBansShaderSha256` (a test checks it).
const List<String> kBeamPrivilegedShaderSha256s = [
  '99eb1dfb023d30c338e3c4a4c536b7695b48ca25e27f9ce5f659b6567241736d',
];

/// The Fork6 entry of BEAM's `Rules::get_SignatureStr()` on mainnet. A binary
/// whose rules lack it stalls at block 3928665 forever (HF6, 2026-06-30).
const String kBeamHf6RulesFork = '3928666-96df3f33ee02ad9e';
