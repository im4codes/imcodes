import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import ts from 'typescript';
import { readSource } from '../helpers/read-source.js';

const ROOT = resolve(__dirname, '..', '..');

const SOURCE_PATHS = [
  'native/macos-remote-desktop/macos_remote_desktop_worker_main.mm',
  'native/macos-remote-desktop/pinned_libwebrtc_transport_backend.cc',
  'native/linux-remote-desktop/linux_native_video_source.cc',
  'native/linux-remote-desktop/linux_native_video_source.h',
  'native/linux-remote-desktop/linux_remote_desktop_session.cc',
  'native/remote-desktop-common/platform_interfaces.h',
  'shared/remote-desktop.ts',
  'server/src/ws/remote-desktop-router.ts',
  'server/src/routes/machines.ts',
  'web/src/remote-desktop-client.ts',
  'web/src/components/RemoteDesktopPanel.tsx',
  'native/windows-remote-desktop/worker_main.cc',
  'native/windows-remote-desktop/local_indicator.cc',
  'native/windows-remote-desktop/input_injector.cc',
  'native/windows-remote-desktop/peer_session.cc',
  'native/windows-remote-desktop/pipe_ipc.cc',
  'native/windows-remote-desktop/display_capture.cc',
  'native/windows-remote-desktop/quality_ladder.cc',
  'native/windows-remote-desktop/mf_h264_encoder.cc',
  'native/windows-remote-desktop/mf_h264_encoder.h',
  'native/windows-remote-desktop/virtual_display_controller.cc',
  'native/windows-remote-desktop/worker_policy.cc',
  'native/windows-remote-desktop/unlock_secret.cc',
  'native/windows-remote-desktop/worker_policy.h',
  'native/remote-desktop-common/transport_session_core.cc',
  'native/windows-remote-desktop/windows_platform_adapters.cc',
  'native/windows-virtual-display/virtual_display_driver.cc',
  'native/windows-virtual-display/imcodes-virtual-display.inf',
  'native/remote-desktop-common/quality_ladder.cc',
  'native/remote-desktop-common/transport_session_core.cc',
  'native/remote-desktop-common/loopback_audio_device_module.h',
  'src/node/remote-desktop-worker-host.ts',
  'src/node/remote-desktop-worker-host-core.ts',
  'src/node/self-upgrade.ts',
  'src/node/windows-user-session.ts',
  'scripts/build-node-exe.mjs',
  'scripts/windows-sign-release-artifact.ps1',
] as const;

type SourcePath = (typeof SOURCE_PATHS)[number];
type Sources = Record<SourcePath, string>;

interface Guard {
  path: SourcePath;
  needle: string;
  minimum?: number;
  method?: string;
  after?: string;
  before?: string;
}

interface Contract {
  name: string;
  guards: Guard[];
}

interface Mutation extends Guard {
  name: string;
  contract: string;
}

function loadSources(): Sources {
  return Object.fromEntries(SOURCE_PATHS.map((path) => [
    path,
    readSource(resolve(ROOT, path)),
  ])) as Sources;
}

function occurrences(source: string, needle: string): number {
  return source.split(needle).length - 1;
}

const contracts: Contract[] = [
  {
    name: 'GDI fallback keeps a bounded multi-frame DXGI recovery probe',
    guards: [
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'if (duplication_ && gdi_dxgi_probe_ticks_remaining_ > 0)',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'gdi_dxgi_probe_ticks_remaining_ = kGdiFallbackDxgiProbeTicks;',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'if (CaptureOne(CaptureWaitPolicy::kRequireFreshFrame)) {\n            gdi_active_ = false;',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.h',
        needle: 'inline constexpr int kGdiFallbackDxgiProbeTicks = 30;',
      },
    ],
  },
  {
    // The daemon exemptions must never leak to a controlled node: `exec_enabled`
    // is that node's operator switch, `os` is its enrolled platform and
    // `controlled_capabilities` is its advertised set. A daemon proves those
    // three live instead, by advertising the capability at all.
    name: 'controlled-node admission checks stay controlled-node only',
    guards: [
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'const controlledNode = access.node_role === NODE_ROLE.CONTROLLED;',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'if (controlledNode && !access.exec_enabled)',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        // The platform gate is now the node's enrolled OS agreeing with the
        // platform of the profile it advertises -- Windows, macOS, or Linux
        // -- rather than a hand-written list that silently excluded whichever
        // platform its own two copies (this gate and the one below) forgot.
        // Both now defer to shared/remote-desktop-platform.ts's own mapping.
        needle: 'if (controlledNode && !isRemoteDesktopSupportedControlledNodeOs(access.os))',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: "if (access.os !== controlledNodeOsForRemoteDesktopPlatform(profile.platform)) return 'unsupported_platform';",
      },
    ],
  },
  {
    name: 'continuous access revalidation',
    // One authority resolver is shared by START and renewal. Check each caller
    // and each post-await refresh in its own method/phase, not global counts.
    guards: [
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "resolveStableAccountAccess",
        needle: "this.hooks.resolveAccess ?? resolveRemoteDesktopHostAccess",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "resolveStableAccountAccess",
        needle: "const before = await machineGroupInvalidationRevision(db);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "resolveStableAccountAccess",
        needle: "const revision = await machineGroupInvalidationRevision(db);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "resolveStableAccountAccess",
        needle: "if (epoch === this.authorizationEpoch && before === revision) return { access, epoch, revision };",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "resolveStableAccountAccess",
        needle: "!machineGroupInvalidationReady(db)",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        needle: "snapshot = await this.resolveStableAccountAccess(db, userId, queryStartedAt);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        needle: "this.reject(socket, start.requestId, accessError.error, accessError.retryable);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "renewLeaseExclusive",
        needle: "access = (await this.resolveStableAccountAccess(db, route.actor.userId, this.now())).access;",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "renewLeaseExclusive",
        needle: "this.revalidationFailure(access)",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "refreshAccountAccess",
        needle: "? snapshot : this.resolveStableAccountAccess(db, userId, this.now());",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        after: "await this.routeRegistry.reserve(db,",
        before: "this.routesBySession.set(sessionId, route);",
        needle: "snapshot = await this.refreshAccountAccess(db, userId, snapshot);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        after: "await this.routeRegistry.reserve(db,",
        before: "this.routesBySession.set(sessionId, route);",
        needle: "this.reject(socket, start.requestId, changedAccessError.error, changedAccessError.retryable);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        after: "await this.routeRegistry.activate(db,",
        before: "const authority = {",
        needle: "snapshot = await this.refreshAccountAccess(db, userId, snapshot);",
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        method: "authorize",
        after: "await this.routeRegistry.activate(db,",
        before: "const authority = {",
        needle: "this.failRoute(route, terminalReason, true);",
      },
    ],
  },
  {
    name: 'requester socket and daemon generation binding',
    guards: [
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'route.socket !== socket',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'route.daemonGeneration !== this.hooks.daemonGeneration()',
      },
    ],
  },
  {
    name: 'bounded lease teardown',
    guards: [
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'route.leaseExpiresAt <= this.now()',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.LEASE_EXPIRED, true)',
      },
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'clearTimeout(route.leaseTimer)',
      },
    ],
  },
  {
    // Every layout refusal has to reach the controller: without these, a
    // command that cannot be carried out is indistinguishable from a lost
    // click, which is exactly how the resolution switch failed silently.
    name: 'refused layout commands are answered, not swallowed',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected(kind.c_str(), kRejectNotPermitted)',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected(kind.c_str(), kRejectRateLimited, display_id)',
        minimum: 3,
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'return restore_current_status(kRejectModeUnsupported);',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected("set_display_mode", kRejectModeChangeFailed, id)',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected("set_display_scale", kRejectScaleChangeFailed,',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected("select_display", kRejectCaptureFailed, id)',
        minimum: 2,
      },
      {
        // Answering is bounded like every other outbound frame.
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'if (!ConsumeRate("reject", 60, std::chrono::minutes(1))) return false;',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'this.publishControlRejection(',
        minimum: 3,
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: "t(`remote_desktop.control_rejected.${rejection.reason}`)",
      },
    ],
  },
  {
    name: 'browser and worker release-all',
    guards: [
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'this.releaseAll();',
        minimum: 5,
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'input_->ReleaseOwner(authority_.session_id)',
      },
    ],
  },
  {
    name: 'pointer cancellation preserves held modifiers',
    guards: [
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'clientRef.current?.releasePointerButtons();',
        minimum: 2,
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'releasePointerButtons(): void {',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'kind: REMOTE_DESKTOP_POINTER_KIND.BUTTON_UP,',
      },
    ],
  },
  {
    name: 'desktop double-click completes its second click atomically',
    guards: [
      {
        path: 'shared/remote-desktop.ts',
        needle: "BUTTON_CLICK: 'button_click',",
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'clientRef.current?.pointerClick(button, sendPoint?.x, sendPoint?.y)',
      },
      {
        path: 'native/windows-remote-desktop/input_injector.cc',
        needle: 'return Dispatch(inputs.data(), static_cast<UINT>(inputs.size()));',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'root["atomicButtonClick"] = true;',
      },
    ],
  },
  {
    name: 'layout-correlated input enable and explicit removed-display choice',
    guards: [
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const statusMatchesConsumedTopology =',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'message.layoutRevision === this.snapshot.layoutRevision',
      },
      {
        path: 'shared/remote-desktop.ts',
        needle: "FRAME_PRESENTED: 'frame_presented',",
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'video.requestVideoFrameCallback(onPresentedFrame)',
        minimum: 2,
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'acknowledgePresentedFrame(frameWidth: number, frameHeight: number): boolean {',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const statusMatchesPresentedFrame =',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: '} else if (kind == "frame_presented") {',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'bool PresentedFrameMatchesDisplay(',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'DisplaySelectionRequiresExplicitChoice(candidates, previous_id)',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: '&& !selection_required_',
      },
    ],
  },
  {
    name: 'DXGI production capture wiring',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'DxgiDesktopSource::Create(',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'source->Start();',
      },
    ],
  },
  {
    name: 'display-stack reset and bounded worker recovery',
    guards: [
      {
        path: 'native/windows-remote-desktop/local_indicator.cc',
        needle: 'case WM_DWMCOMPOSITIONCHANGED:',
      },
      {
        path: 'native/windows-remote-desktop/local_indicator.cc',
        needle: 'environment_changed_(kEnvironmentCompositionChanged);',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'AdvanceTopologyRefreshDebounce(topology_refresh_requested,',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'CurrentDwmProcessIdForCurrentSession()',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'AdvanceCompositorProcessGeneration(',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'TerminateProcess(GetCurrentProcess(), 16);',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'TerminateProcess(GetCurrentProcess(), 15);',
      },
    ],
  },
  {
    name: 'exact selected-display pointer positioning',
    guards: [
      {
        path: 'native/windows-remote-desktop/input_injector.cc',
        needle: 'if (move_pointer_) return move_pointer_(pixel_x, pixel_y);',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'indicator->MovePointer(x, y)',
      },
      {
        path: 'native/windows-remote-desktop/local_indicator.cc',
        needle: 'SetCursorPos(request->x, request->y) == TRUE',
      },
    ],
  },
  {
    name: 'bounded empty-topology grace under transient DXGI dips',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_policy.h',
        needle: 'kEmptyTopologyGraceTicks',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.h',
        needle: 'AdvanceEmptyTopologyConsecutive(int* consecutive_empty_ticks)',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'AdvanceEmptyTopologyConsecutive(&empty_topology_ticks_)',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'empty_topology_ticks_ = 0;',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'if (displays.empty()) return true;',
      },
    ],
  },
  {
    name: 'presentable first-frame admission',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'candidate->WaitForFirstFrame(',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'first_frame_condition_.wait_for(',
      },
    ],
  },
  {
    name: 'exact reversible virtual-display activation',
    guards: [
      {
        path: 'native/windows-virtual-display/virtual_display_driver.cc',
        needle: 'monitor.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_HDMI;',
      },
      {
        path: 'native/windows-remote-desktop/virtual_display_controller.cc',
        needle: 'lstrcmpW(device.DeviceString, L"IM.codes Headless Display")',
      },
      {
        path: 'native/windows-remote-desktop/virtual_display_controller.cc',
        needle: 'lstrcmpiW(device.DeviceID, kEnumerator)',
      },
      {
        path: 'native/windows-remote-desktop/virtual_display_controller.cc',
        needle: 'CDS_UPDATEREGISTRY | CDS_NORESET',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: "launchWindowsActiveUserCommand(executable, '--activate-virtual-display')",
      },
    ],
  },
  {
    name: 'disconnected console user-session fallback',
    guards: [
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'WTSGetActiveConsoleSessionId',
        minimum: 2,
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 's.State == WTSDisconnected',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 's.SessionID <= 0 || !HasUserToken(s.SessionID)',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'activeCandidate == -2',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'if (TryDisconnectedUserSessionId(out sid)) {\n        ReconnectSessionToConsole(sid);',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'ambiguous disconnected user sessions',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'Path.Combine(Environment.SystemDirectory, "tscon.exe")',
      },
    ],
  },
  {
    name: 'auto unlock stays write-only and operator-gated',
    guards: [
      {
        // The secret is DPAPI-encrypted machine-scope in a SYSTEM-only file.
        path: 'native/windows-remote-desktop/unlock_secret.cc',
        needle: 'CRYPTPROTECT_LOCAL_MACHINE',
      },
      {
        path: 'native/windows-remote-desktop/unlock_secret.cc',
        needle: 'D:P(A;;FA;;;SY)',
      },
      {
        // Typed only for a watching controller, once per lock.
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'type_attempts_this_lock < kAutoUnlockAttemptsPerLock',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'SelectAutoUnlockStep(\n        UnlockSecret::Configured(), ControllerPresentOnSignaling(),\n        g_input_desktop_ready.load()',
      },
      {
        // The secret reaches the worker through stdin, never argv.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: "child.stdin?.end(Buffer.from(secret, 'utf8'))",
      },
      {
        // The Server relays and records a boolean, never the value.
        path: 'server/src/routes/machines.ts',
        needle: 'auto_unlock_configured = $2',
      },
    ],
  },
  {
    name: 'one console-session worker that follows the desktop',
    guards: [
      {
        path: 'src/node/windows-user-session.ts',
        needle: "child.stdin?.end(powershellStdinCommand(linkedTokenScript), 'utf8');",
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'StartSystemInSession(exe, argsLine, sid,',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'this.retryOnOtherDesktop(event.value, tracked)',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'TerminalEnvelope(signal.authority, "protected_desktop", detail)',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'REMOTE_DESKTOP_MSG.RENEGOTIATE',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'await this.renegotiate();',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'WindowsIdentity.GetCurrent().User.Value != "S-1-5-18"',
      },
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'SetTokenInformation(primary, TokenSessionId, ref sid, sizeof(int))',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'FollowDesktopsOnSignaling()',
        minimum: 3,
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'SelectDesktopFollowAction',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'kEnvironmentSessionUnavailable |\n                    kEnvironmentSessionAvailable',
      },
      {
        path: 'native/windows-remote-desktop/local_indicator.cc',
        needle: 'kEnvironmentSessionLocked',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'BindCaptureThreadToRequestedDesktop',
        minimum: 2,
      },
      {
        // The clipboard is the one capability that must not follow: it belongs
        // to the signed-in user's desktop only.
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'ClipboardAllowedOnDesktop(indicator_->BoundDesktop())',
        minimum: 2,
      },
      {
        // Input is refused while the worker is between desktops.
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'g_input_desktop_ready',
        minimum: 4,
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'CaptureDesktopGdi()',
        minimum: 2,
      },
    ],
  },
  {
    name: 'cross-session handover keeps the mounted browser peer',
    guards: [
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'private seamlessHandover = false;',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const peer = this.peer;',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const sdp = await this.createAndCommitLocalOffer(peer, { iceRestart: true }, signalingEpoch);',
        minimum: 2,
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const offer = await peer.createOffer(options);',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'if (!this.peer?.remoteDescription || this.awaitingAnswer)',
      },
    ],
  },
  {
    name: 'capture falls back to GDI when DXGI never presents',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'CaptureFallback::kDesktopGdi',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'AdvanceGdiFallbackState(',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'kFirstFrameWaitsBeforeGdiFallback',
      },
    ],
  },
  {
    name: 'worker never opens the platform audio device',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle:
          'dependencies.adm =\n        webrtc::make_ref_counted<LoopbackAudioDeviceModule>(std::move(audio_buffer))',
      },
      {
        path: 'native/remote-desktop-common/loopback_audio_device_module.h',
        needle: 'AudioDeviceModuleDefault<',
      },
    ],
  },
  {
    name: 'native worker faults are reported, never silent',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'SetUnhandledExceptionFilter(ReportCrashToDaemon)',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'TerminateProcess(GetCurrentProcess(), 20)',
      },
      {
        path: 'src/node/remote-desktop-worker-host-core.ts',
        needle: 'validateRemoteDesktopWorkerCrash(value, this.options.nonce)',
      },
    ],
  },
  {
    name: 'Windows 10 and 11 UMDF reflector compatibility',
    guards: [
      {
        path: 'native/windows-virtual-display/imcodes-virtual-display.inf',
        needle: 'AddService=WUDFRd,0x000001fa,WUDFRD_ServiceInstall',
      },
      {
        path: 'native/windows-virtual-display/imcodes-virtual-display.inf',
        needle: 'ServiceBinary=%12%\\WUDFRd.sys',
      },
    ],
  },
  {
    name: 'Windows WebRTC socket and trickle ICE readiness',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'webrtc::WinsockInitializer winsock;',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'if (winsock.error() != 0) return 14;',
      },
      {
        path: 'native/remote-desktop-common/transport_session_core.cc',
        needle: 'pending_remote_ice_.push_back(std::move(candidate));',
      },
      {
        path: 'native/remote-desktop-common/transport_session_core.cc',
        needle: 'return FlushRemoteIce();',
      },
    ],
  },
  {
    name: 'upstream WebRTC desktop quality allocation',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'webrtc::VideoTrackInterface::ContentHint::kDetailed',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'encoding.max_bitrate_bps = static_cast<int>(kMaxViewerVideoBitrateBps)',
      },
      {
        // Unset, libwebrtc caps the whole stream at 2.5 Mbps.
        path: 'native/macos-remote-desktop/pinned_libwebrtc_transport_backend.cc',
        needle: 'imcodes::rd::ApplyVideoSenderBitrateLimits(',
      },
      {
        path: 'native/linux-remote-desktop/linux_remote_desktop_session.cc',
        needle: 'imcodes::rd::ApplyVideoSenderBitrateLimits(',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'bitrate_settings.start_bitrate_bps =',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'ApplyTransportBitratePolicy(!relayed)',
        minimum: 2,
      },
      {
        path: 'native/remote-desktop-common/quality_ladder.cc',
        needle: 'direct ? kInitialVideoBitrateBps : kInitialTransportBitrateBps',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'webrtc::DegradationPreference::MAINTAIN_RESOLUTION',
      },
      {
        path: 'native/linux-remote-desktop/linux_remote_desktop_session.cc',
        needle: 'transport_core_.ResolveCaptureTargetFps()',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'transport_core_.ResolveCaptureTargetFps()',
      },
    ],
  },
  {
    name: 'sticky hardware encoder fallback across rate changes',
    guards: [
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.h',
        needle: 'bool hardware_disqualified_ = false;',
      },
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'ShouldAttemptHardwareEncoder(prefer_hardware_, hardware_disqualified_)',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'hardware_disqualified_ = true;',
        minimum: 3,
      },
    ],
  },
  {
    name: 'signed worker software encoder qualification override',
    guards: [
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'IMCODES_REMOTE_DESKTOP_ENCODER_MODE',
      },
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'HardwareEncoderAllowedByEnvironment()',
        minimum: 2,
      },
    ],
  },
  {
    name: 'native media progress circuit breaker',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'session->CheckMediaProgress();',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'transport_core_.RecordMediaProgress(',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'RequestSoftwareFallbackForSession(authority_.session_id)',
      },
    ],
  },
  {
    name: 'reconnect forces process-local software encoder recovery',
    guards: [
      {
        path: 'server/src/ws/remote-desktop-router.ts',
        needle: 'reconnectAttempt: route.reconnectAttempt',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'signal.authority.reconnect_attempt > 0',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'DisqualifyHardwareEncoderForProcess();',
      },
    ],
  },
  {
    name: 'bounded native media teardown before reconnect',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SetTrack(nullptr)',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'source_.reset();',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'previous_source.reset();',
      },
    ],
  },
  {
    name: 'native input channel accepts initial zero sequence without replay',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'InputSequenceIsFresh(previous != last_sequence_by_channel_.end()',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'return !has_previous || current_sequence > previous_sequence;',
      },
    ],
  },
  {
    name: 'native video rendering',
    guards: [
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: '<video',
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'ref={videoRef}',
      },
    ],
  },
  {
    name: 'reviewed TURN conversion',
    guards: [
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'toWebRtcIceServers(authority.iceServers)',
      },
    ],
  },
  {
    name: 'existing file-transfer reuse',
    guards: [
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'uploadFileWithDirectFallback({',
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'createMachineFileHandle(machine.serverId, path, controller.signal)',
      },
    ],
  },
  {
    name: 'per-display fixed resolution switching',
    guards: [
      {
        path: 'shared/remote-desktop.ts',
        needle: "SET_DISPLAY_MODE: 'set_display_mode',",
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'const LAYOUT_TRANSITION_TIMEOUT_MS =',
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'onContextMenu={(event) => {',
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'onPointerDown={(event) => beginDisplayTabLongPress(event, display.id)}',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'bool IsAllowedRemoteDisplayMode(int width, int height)',
      },
      {
        path: 'native/windows-remote-desktop/windows_platform_adapters.cc',
        needle: 'ChangeDisplaySettingsExW(display->device_name.c_str(), &mode, nullptr,',
        minimum: 2,
      },
      {
        // Each recovery path names why it gave up, so the controller is told
        // instead of watching the resolution silently stay put.
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'return restore_current_status(kReject',
        minimum: 3,
      },
    ],
  },
  {
    // Which resolutions exist is the node's answer. A monitor-less GPU often
    // offers exactly one, so a fixed menu of common sizes is a control that
    // mostly does nothing — the list has to come from the driver.
    name: 'resolutions offered are the ones the node reports',
    guards: [
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'EnumerateDisplayModes(info.device_name, info.width, info.height)',
      },
      {
        // The screen's own mode is never the one trimmed away.
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'void FinalizeDisplayModeList(',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'value["modes"] = modes;',
      },
      {
        path: 'shared/remote-desktop.ts',
        needle: 'REMOTE_DESKTOP_DISPLAY_MODE_LIMITS',
        minimum: 4,
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'displayModeOptions(display).map(',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'display?.modes ?? REMOTE_DESKTOP_COMMON_DISPLAY_MODES',
      },
    ],
  },
  {
    // The browser already presents the operator's local cursor. Compositing a
    // second Windows cursor into the video makes stale hover delivery visible
    // as a frozen duplicate cursor.
    name: 'captured video omits the duplicate remote pointer',
    guards: [
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'constexpr bool kEmbedRemoteCursorInVideo = false;',
      },
    ],
  },
  {
    // A warm worker exits between sessions and Windows only reports the dead
    // pipe on the next write. The recovery for that existed; a settled start
    // promise made it a no-op, so the first connect after any quiet period
    // ended as worker_failed.
    name: 'a dead idle pipe cold-starts a replacement instead of failing the session',
    guards: [
      {
        // A settled start with no live pipe is retired, so it cannot stand in
        // for a worker that is not there.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'later start a silent no-op that reports success with no worker.\n          this.startPromise = null;',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'if (recoverIdlePrepare && (!this.socket || this.socket.destroyed)) {',
      },
      {
        // The recovery is verified: a replacement that never came up drops the
        // authority instead of leaving it tracked forever.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: "throw new Error('remote_desktop_worker_recovery_failed');",
        minimum: 2,
      },
      {
        // One cold start at a time: the memo is set with no await after the
        // check that decides to start.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle:
          'const attempt = this.startPromise\n      ?? this.beginWorkerStart(\n        requestedMode,\n        forceSecureConsole,\n        correlationId,\n        startedAt,\n      );\n    this.startPromise = attempt;',
      },
      {
        // Handing the listener back never waits on connections that may never
        // end.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'for (const pending of this.pendingHelloSockets) pending.destroy();',
      },
      {
        // The offer that follows a PREPARE waits for that PREPARE's cold start
        // instead of being declined as a dead worker.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle:
          'const diagnosticAuthority = this.core.get(outboundCommand.sessionId);\n      if (!diagnosticAuthority) return false;\n      await this.ensureStarted(\n        WORKER_LAUNCH_MODE.SESSION,\n        false,\n        diagnosticAuthority.metadata.correlationId,\n        diagnosticAuthority.metadata.startedAt,\n      );',
      },
      {
        // Waiting for process start alone is insufficient: concurrent
        // continuations may otherwise write OFFER before PREPARE.
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'await this.core.waitForPreparing(command.sessionId);',
      },
    ],
  },
  {
    // `inbound-rtp` exists from the moment the transceiver does, with zero
    // bytes, so the stall rule cannot be applied before the first byte: on a
    // relayed path with a cold worker it kills healthy connections, which is
    // what made almost every first connect reconnect.
    name: 'media that has not started is not treated as media that stalled',
    guards: [
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'if (inbound.bytesReceived > this.mediaBaselineBytesReceived) this.mediaStarted = true;',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'REMOTE_DESKTOP_LIMITS.FIRST_MEDIA_TIMEOUT_MS',
      },
      {
        path: 'shared/remote-desktop.ts',
        needle: 'FIRST_MEDIA_TIMEOUT_MS:',
      },
    ],
  },
  {
    // On a relayed link everything shares one ordered pipe, so whichever goes
    // first decides how long the other waits. The input channels' handshake is
    // a few small packets; the opening video is megabits.
    name: 'the input channels get the link before the picture does',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'void PeerSession::ActivateVideoIfReady() {',
      },
      {
        // The video sender starts inactive and is let out later.
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'encoding.active = false;',
      },
      {
        // Bounded: a viewer that never opens all three still gets a picture.
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'kVideoGateTimeoutMs',
      },
      {
        // Replay protection stays per channel, or the reliable stream keeps
        // invalidating the motion in flight on the unreliable one.
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'last_sequence_by_channel_[channel] = sequence;',
        minimum: 2,
      },
    ],
  },
  {
    // A connected, controlling session that cannot type is the most opaque
    // state this protocol has — the whole toolbar greys out with nothing to
    // explain it — and the viewer only learned about the change on the next
    // lease renewal, seconds later.
    name: 'input readiness is explained and published as it changes',
    guards: [
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'const char* PeerSession::InputBlockedReason() const {',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'if (const char* blocked = InputBlockedReason()) root["inputBlocked"] = blocked;',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'session->PublishInputReadinessIfChanged();',
      },
      {
        path: 'shared/remote-desktop.ts',
        needle: 'REMOTE_DESKTOP_INPUT_BLOCKED = {',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'this.requirePresentedFrameForCurrentTopology();',
        minimum: 3,
      },
    ],
  },
  {
    // A locked machine rests on the lock curtain, which has no password box:
    // typing without waking it first is what made auto unlock do nothing at
    // all. The manual control exists because the sign-in UI can still swallow
    // a keystroke, and it must answer the operator either way.
    name: 'answering the sign-in screen wakes it, types once, and can be retried',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'AutoUnlockStep SelectAutoUnlockStep(',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'AutoUnlockStep::kRaiseCredentialUi',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'MaybeAutoUnlockOnSignaling(input_desktop)',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'bool CurrentSessionIsLocked()',
      },
      {
        // WTS_SESSIONSTATE_LOCK is 0: a mask test reports every locked machine
        // as unlocked, which is precisely how this shipped doing nothing.
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'SessionFlags == WTS_SESSIONSTATE_LOCK',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'session->SetSignInState(sign_in_screen, unlock_available)',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'SendControlRejected(kind.c_str(), kRejectUnlockUnavailable)',
      },
      {
        path: 'shared/remote-desktop.ts',
        needle: "UNLOCK: 'unlock',",
      },
      {
        path: 'web/src/components/RemoteDesktopPanel.tsx',
        needle: 'clientRef.current?.requestUnlock()',
      },
      {
        path: 'web/src/remote-desktop-client.ts',
        needle: 'computeUnlockEnabled(',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'const bool is_unlock = kind == "unlock";',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'ShouldQueuePendingUnlockRequest(',
      },
      {
        path: 'native/macos-remote-desktop/macos_remote_desktop_worker_main.mm',
        needle: 'cached_unlock_configured',
      },
    ],
  },
  {
    // Locking a session moves the input desktop more than once, and Windows can
    // refuse the move mid-flight. Capture must therefore be reconciled against
    // what each source reports it is reading, every tick — assuming a requested
    // rebind landed is what froze the picture with no way back.
    name: 'capture follows the displayed desktop across a lock',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'ReconcileCaptureDesktopOnSignaling(input_desktop)',
        minimum: 2,
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'ShouldRebindCapture(input_desktop, source.source->BoundDesktop())',
      },
      {
        path: 'native/windows-remote-desktop/worker_main.cc',
        needle: 'DesktopFollowSettled(input_desktop, &desktop_follow_candidate_)',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'if (desktop_rebind_requested_.load() &&',
      },
      {
        path: 'native/windows-remote-desktop/display_capture.cc',
        needle: 'bound_desktop_name_ = requested.empty()',
      },
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: 'bool DesktopFollowSettled(',
      },
    ],
  },
  {
    name: 'real-display hotplug preference',
    guards: [
      {
        path: 'native/windows-remote-desktop/worker_policy.cc',
        needle: '!preferred->imcodes_virtual || real_available == candidates.end()',
      },
      {
        path: 'native/windows-remote-desktop/peer_session.cc',
        needle: 'display.imcodes_virtual});',
      },
    ],
  },
  {
    name: 'signed Windows worker launch and driver copy boundary',
    guards: [
      {
        path: 'scripts/build-node-exe.mjs',
        needle: "runWindowsReleaseSigning('Sign', outPath, windowsReleaseSignerSha256);",
      },
      {
        path: 'scripts/windows-sign-release-artifact.ps1',
        needle: '$ActualSignerSha256 -cne $ExpectedSignerSha256.ToLowerInvariant()',
      },
      {
        path: 'scripts/build-node-exe.mjs',
        needle: "runWindowsReleaseSigning('Remove', destination);",
      },
      {
        path: 'scripts/build-node-exe.mjs',
        needle: '__IMCODES_WINDOWS_RELEASE_SIGNER_SHA256__',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'verifyRemoteDesktopWorkerArtifactForLaunch',
        minimum: 2,
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'await this.verifiedArtifactForLaunch()',
        minimum: 3,
      },
      {
        path: 'src/node/self-upgrade.ts',
        needle: '& $verifyRemoteDesktopArtifactSet $pendingRemoteDesktop',
      },
      {
        path: 'src/node/self-upgrade.ts',
        needle: '& $verifyRemoteDesktopArtifactSet $dstRemoteDesktop',
      },
    ],
  },
  {
    name: 'sticky hardware fallback and null-safe encoder drain',
    guards: [
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'DisqualifyHardwareEncoderForProcess();',
      },
      {
        path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
        needle: 'if (transform_)\n      transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);',
      },
    ],
  },
  {
    name: 'nonblocking named-pipe ACL before active-user launch',
    guards: [
      {
        path: 'src/node/windows-user-session.ts',
        needle: 'return new Promise((resolve, reject) => {',
      },
      {
        path: 'src/node/remote-desktop-worker-host.ts',
        needle: 'await (this.options.allowPipeClients',
      },
    ],
  },
];

const mutations: Mutation[] = [
  {
    name: 'let a cached GDI frame impersonate DXGI recovery',
    contract: 'GDI fallback keeps a bounded multi-frame DXGI recovery probe',
    path: 'native/windows-remote-desktop/display_capture.cc',
    needle: 'CaptureWaitPolicy::kRequireFreshFrame',
  },
  {
    name: 'let the stored secret be typed without a watching controller',
    contract: 'auto unlock stays write-only and operator-gated',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'SelectAutoUnlockStep(\n        UnlockSecret::Configured(), ControllerPresentOnSignaling(),\n        g_input_desktop_ready.load()',
  },
  {
    name: 'put the sign-in secret on the worker command line',
    contract: 'auto unlock stays write-only and operator-gated',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle: "child.stdin?.end(Buffer.from(secret, 'utf8'))",
  },
  {
    name: 'drop the browser side of the desktop handover',
    contract: 'one console-session worker that follows the desktop',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'await this.renegotiate();',
  },
  {
    name: 'replace the mounted browser peer during a Windows console handover',
    contract: 'cross-session handover keeps the mounted browser peer',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'private seamlessHandover = false;',
  },
  {
    name: 'end the peer when Windows logs on or off',
    contract: 'one console-session worker that follows the desktop',
    path: 'native/windows-remote-desktop/worker_policy.cc',
    needle: 'kEnvironmentSessionUnavailable |\n                    kEnvironmentSessionAvailable',
  },
  {
    name: 'let a stale desktop choice stand',
    contract: 'one console-session worker that follows the desktop',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle: 'this.retryOnOtherDesktop(event.value, tracked)',
  },
  {
    name: 'stop reporting a wrong-desktop prepare',
    contract: 'one console-session worker that follows the desktop',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'TerminalEnvelope(signal.authority, "protected_desktop", detail)',
  },
  {
    name: 'let a desktop that never presents stall capture',
    contract: 'capture falls back to GDI when DXGI never presents',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'CaptureFallback::kDesktopGdi',
  },
  {
    name: 'drop the first-frame fallback decision',
    contract: 'capture falls back to GDI when DXGI never presents',
    path: 'native/windows-remote-desktop/display_capture.cc',
    needle: 'AdvanceGdiFallbackState(',
  },
  {
    name: 'let a native fault look like an ordinary disconnect',
    contract: 'native worker faults are reported, never silent',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'SetUnhandledExceptionFilter(ReportCrashToDaemon)',
  },
  {
    name: 'drop the daemon side of the crash report',
    contract: 'native worker faults are reported, never silent',
    path: 'src/node/remote-desktop-worker-host-core.ts',
    needle: 'validateRemoteDesktopWorkerCrash(value, this.options.nonce)',
  },
  {
    name: 'let the media engine build the platform audio device',
    contract: 'worker never opens the platform audio device',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle:
      'dependencies.adm =\n        webrtc::make_ref_counted<LoopbackAudioDeviceModule>(std::move(audio_buffer))',
  },
  {
    name: 'exempt a controlled node from its exec switch',
    contract: 'controlled-node admission checks stay controlled-node only',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'if (controlledNode && !access.exec_enabled)',
  },
  {
    name: 'stop distinguishing a daemon host from a controlled node',
    contract: 'controlled-node admission checks stay controlled-node only',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'const controlledNode = access.node_role === NODE_ROLE.CONTROLLED;',
  },
  {
    name: 'remove access revalidation',
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'this.hooks.resolveAccess ?? resolveRemoteDesktopHostAccess',
  },
  {
    name: "remove centralized authority resolver",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "resolveStableAccountAccess",
    needle: "this.hooks.resolveAccess ?? resolveRemoteDesktopHostAccess",
  },
  {
    name: "remove pre-query durable revision",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "resolveStableAccountAccess",
    needle: "const before = await machineGroupInvalidationRevision(db);",
  },
  {
    name: "remove post-query durable revision",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "resolveStableAccountAccess",
    needle: "const revision = await machineGroupInvalidationRevision(db);",
  },
  {
    name: "remove stable epoch and revision result",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "resolveStableAccountAccess",
    needle: "if (epoch === this.authorizationEpoch && before === revision) return { access, epoch, revision };",
  },
  {
    name: "remove controlled invalidation readiness",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "resolveStableAccountAccess",
    needle: "!machineGroupInvalidationReady(db)",
  },
  {
    name: "remove account START stable resolution",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    needle: "snapshot = await this.resolveStableAccountAccess(db, userId, queryStartedAt);",
  },
  {
    name: "remove account START refusal",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    needle: "this.reject(socket, start.requestId, accessError.error, accessError.retryable);",
  },
  {
    name: "remove renewal stable resolution",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "renewLeaseExclusive",
    needle: "access = (await this.resolveStableAccountAccess(db, route.actor.userId, this.now())).access;",
  },
  {
    name: "remove renewal live refusal",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "renewLeaseExclusive",
    needle: "this.revalidationFailure(access)",
  },
  {
    name: "remove refresh reruns stale authority",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "refreshAccountAccess",
    needle: "? snapshot : this.resolveStableAccountAccess(db, userId, this.now());",
  },
  {
    name: "remove post-reserve authority refresh",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    after: "await this.routeRegistry.reserve(db,",
    before: "this.routesBySession.set(sessionId, route);",
    needle: "snapshot = await this.refreshAccountAccess(db, userId, snapshot);",
  },
  {
    name: "remove post-reserve refusal",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    after: "await this.routeRegistry.reserve(db,",
    before: "this.routesBySession.set(sessionId, route);",
    needle: "this.reject(socket, start.requestId, changedAccessError.error, changedAccessError.retryable);",
  },
  {
    name: "remove post-activate authority refresh",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    after: "await this.routeRegistry.activate(db,",
    before: "const authority = {",
    needle: "snapshot = await this.refreshAccountAccess(db, userId, snapshot);",
  },
  {
    name: "remove post-activate refusal",
    contract: 'continuous access revalidation',
    path: 'server/src/ws/remote-desktop-router.ts',
    method: "authorize",
    after: "await this.routeRegistry.activate(db,",
    before: "const authority = {",
    needle: "this.failRoute(route, terminalReason, true);",
  },
  {
    name: 'remove requester socket binding',
    contract: 'requester socket and daemon generation binding',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'route.socket !== socket',
  },
  {
    name: 'remove daemon generation binding',
    contract: 'requester socket and daemon generation binding',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'route.daemonGeneration !== this.hooks.daemonGeneration()',
  },
  {
    name: 'remove lease expiry teardown',
    contract: 'bounded lease teardown',
    path: 'server/src/ws/remote-desktop-router.ts',
    needle: 'this.failRoute(route, REMOTE_DESKTOP_TERMINAL_REASON.LEASE_EXPIRED, true)',
  },
  {
    name: 'remove browser release-all',
    contract: 'browser and worker release-all',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'this.releaseAll();',
  },
  {
    name: 'restore modifier-dropping pointer cancellation',
    contract: 'pointer cancellation preserves held modifiers',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'clientRef.current?.releasePointerButtons();',
  },
  {
    name: 'remove selective pointer-button release',
    contract: 'pointer cancellation preserves held modifiers',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'releasePointerButtons(): void {',
  },
  {
    name: 'remove browser status-layout correlation',
    contract: 'layout-correlated input enable and explicit removed-display choice',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'const statusMatchesConsumedTopology =',
  },
  {
    name: 'remove browser presented-frame correlation',
    contract: 'layout-correlated input enable and explicit removed-display choice',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'const statusMatchesPresentedFrame =',
  },
  {
    name: 'remove native presented-frame acknowledgement gate',
    contract: 'layout-correlated input enable and explicit removed-display choice',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: '} else if (kind == "frame_presented") {',
  },
  {
    name: 'remove explicit selection after selected display removal',
    contract: 'layout-correlated input enable and explicit removed-display choice',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'DisplaySelectionRequiresExplicitChoice(candidates, previous_id)',
  },
  {
    name: 'remove worker release-all',
    contract: 'browser and worker release-all',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'input_->ReleaseOwner(authority_.session_id)',
  },
  {
    name: 'remove DXGI source creation',
    contract: 'DXGI production capture wiring',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'DxgiDesktopSource::Create(',
  },
  {
    name: 'remove first-frame admission wait',
    contract: 'presentable first-frame admission',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'candidate->WaitForFirstFrame(',
  },
  {
    name: 'remove exact virtual-display identity guard',
    contract: 'exact reversible virtual-display activation',
    path: 'native/windows-remote-desktop/virtual_display_controller.cc',
    needle: 'lstrcmpW(device.DeviceString, L"IM.codes Headless Display")',
  },
  {
    name: 'restore Windows 10-unavailable internal connector semantics',
    contract: 'exact reversible virtual-display activation',
    path: 'native/windows-virtual-display/virtual_display_driver.cc',
    needle: 'monitor.MonitorType = DISPLAYCONFIG_OUTPUT_TECHNOLOGY_HDMI;',
  },
  {
    name: 'remove disconnected console fallback',
    contract: 'disconnected console user-session fallback',
    path: 'src/node/windows-user-session.ts',
    needle: 's.State == WTSDisconnected',
  },
  {
    name: 'remove Windows 10 UMDF function-driver association',
    contract: 'Windows 10 and 11 UMDF reflector compatibility',
    path: 'native/windows-virtual-display/imcodes-virtual-display.inf',
    needle: 'AddService=WUDFRd,0x000001fa,WUDFRD_ServiceInstall',
  },
  {
    name: 'remove Winsock initialization',
    contract: 'Windows WebRTC socket and trickle ICE readiness',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'webrtc::WinsockInitializer winsock;',
  },
  {
    name: 'remove pre-SDP trickle ICE queueing',
    contract: 'Windows WebRTC socket and trickle ICE readiness',
    path: 'native/remote-desktop-common/transport_session_core.cc',
    needle: 'pending_remote_ice_.push_back(std::move(candidate));',
  },
  {
    name: 'remove upstream desktop bitrate allocation',
    contract: 'upstream WebRTC desktop quality allocation',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'encoding.max_bitrate_bps = static_cast<int>(kMaxViewerVideoBitrateBps)',
  },
  {
    name: 'remove native video element',
    contract: 'native video rendering',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: '<video',
  },
  {
    name: 'remove native media progress maintenance wiring',
    contract: 'native media progress circuit breaker',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'session->CheckMediaProgress();',
  },
  {
    name: 'remove native media progress per-session software fallback',
    contract: 'native media progress circuit breaker',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'RequestSoftwareFallbackForSession(authority_.session_id)',
  },
  {
    name: 'restore rejection of the first zero sequence',
    contract: 'native input channel accepts initial zero sequence without replay',
    path: 'native/windows-remote-desktop/worker_policy.cc',
    needle: 'return !has_previous || current_sequence > previous_sequence;',
  },
  {
    name: 'remove reconnect software recovery gate',
    contract: 'reconnect forces process-local software encoder recovery',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'signal.authority.reconnect_attempt > 0',
  },
  {
    name: 'remove pre-close video sender detachment',
    contract: 'bounded native media teardown before reconnect',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'SetTrack(nullptr)',
  },
  {
    name: 'remove capture-source release on media teardown',
    contract: 'bounded native media teardown before reconnect',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'source_.reset();',
  },
  {
    name: 'remove old capture-source release after successful replacement',
    contract: 'bounded native media teardown before reconnect',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'previous_source.reset();',
  },
  {
    name: 'remove reviewed TURN conversion',
    contract: 'reviewed TURN conversion',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'toWebRtcIceServers(authority.iceServers)',
  },
  {
    name: 'remove direct upload reuse',
    contract: 'existing file-transfer reuse',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'uploadFileWithDirectFallback({',
  },
  {
    name: 'remove controlled fetch reuse',
    contract: 'existing file-transfer reuse',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'createMachineFileHandle(machine.serverId, path, controller.signal)',
  },
  {
    name: 'remove fixed resolution protocol kind',
    contract: 'per-display fixed resolution switching',
    path: 'shared/remote-desktop.ts',
    needle: "SET_DISPLAY_MODE: 'set_display_mode',",
  },
  {
    name: 'remove browser resolution command',
    contract: 'per-display fixed resolution switching',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'kind: REMOTE_DESKTOP_CONTROL_KIND.SET_DISPLAY_MODE,',
  },
  {
    name: 'bypass bandwidth-selected capture fps on Linux route or preference change',
    contract: 'upstream WebRTC desktop quality allocation',
    path: 'native/linux-remote-desktop/linux_remote_desktop_session.cc',
    needle: 'transport_core_.ResolveCaptureTargetFps()',
  },
  {
    name: 'bypass bandwidth-selected capture fps on Windows route or preference change',
    contract: 'upstream WebRTC desktop quality allocation',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'transport_core_.ResolveCaptureTargetFps()',
  },
  {
    name: 'remove bounded layout-transition timer',
    contract: 'per-display fixed resolution switching',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'const LAYOUT_TRANSITION_TIMEOUT_MS =',
  },
  {
    name: 'remove display-tab context menu gesture',
    contract: 'per-display fixed resolution switching',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'onContextMenu={(event) => {',
  },
  {
    name: 'remove mobile display-tab long press',
    contract: 'per-display fixed resolution switching',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'onPointerDown={(event) => beginDisplayTabLongPress(event, display.id)}',
  },
  {
    name: 'remove native display-mode allowlist',
    contract: 'per-display fixed resolution switching',
    path: 'native/windows-remote-desktop/worker_policy.cc',
    needle: 'bool IsAllowedRemoteDisplayMode(int width, int height)',
  },
  {
    name: 'remove native unsupported-mode recovery',
    contract: 'per-display fixed resolution switching',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'return restore_current_status(kReject',
  },
  {
    name: 'go back to a fixed resolution menu',
    contract: 'resolutions offered are the ones the node reports',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'displayModeOptions(display).map(',
  },
  {
    name: 'put the duplicate remote pointer back into captured video',
    contract: 'captured video omits the duplicate remote pointer',
    path: 'native/windows-remote-desktop/display_capture.cc',
    needle: 'constexpr bool kEmbedRemoteCursorInVideo = false;',
  },
  {
    name: 'decline a tracked session message while its worker is still starting',
    contract: 'a dead idle pipe cold-starts a replacement instead of failing the session',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle:
      'const diagnosticAuthority = this.core.get(outboundCommand.sessionId);\n      if (!diagnosticAuthority) return false;\n      await this.ensureStarted(\n        WORKER_LAUNCH_MODE.SESSION,\n        false,\n        diagnosticAuthority.metadata.correlationId,\n        diagnosticAuthority.metadata.startedAt,\n      );',
  },
  {
    name: 'allow an offer to overtake its prepare after a cold start',
    contract: 'a dead idle pipe cold-starts a replacement instead of failing the session',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle: 'await this.core.waitForPreparing(command.sessionId);',
  },
  {
    name: 'let a settled start promise stand in for a live worker',
    contract: 'a dead idle pipe cold-starts a replacement instead of failing the session',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle: 'later start a silent no-op that reports success with no worker.\n          this.startPromise = null;',
  },
  {
    name: 'apply the stall rule before media has started',
    contract: 'media that has not started is not treated as media that stalled',
    path: 'web/src/remote-desktop-client.ts',
    needle: 'if (inbound.bytesReceived > this.mediaBaselineBytesReceived) this.mediaStarted = true;',
  },
  {
    name: 'send the picture before the input channels are up',
    contract: 'the input channels get the link before the picture does',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'encoding.active = false;',
  },
  {
    name: 'stop publishing input readiness as it changes',
    contract: 'input readiness is explained and published as it changes',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'session->PublishInputReadinessIfChanged();',
  },
  {
    name: 'type the secret without waking the lock curtain',
    contract: 'answering the sign-in screen wakes it, types once, and can be retried',
    path: 'native/windows-remote-desktop/worker_policy.cc',
    needle: 'AutoUnlockStep::kRaiseCredentialUi',
  },
  {
    name: 'remove the manual unlock control',
    contract: 'answering the sign-in screen wakes it, types once, and can be retried',
    path: 'web/src/components/RemoteDesktopPanel.tsx',
    needle: 'clientRef.current?.requestUnlock()',
  },
  {
    name: 'assume a requested capture rebind landed',
    contract: 'capture follows the displayed desktop across a lock',
    path: 'native/windows-remote-desktop/display_capture.cc',
    needle: 'if (desktop_rebind_requested_.load() &&',
  },
  {
    name: 'follow the desktop flicker Windows shows while locking',
    contract: 'capture follows the displayed desktop across a lock',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'DesktopFollowSettled(input_desktop, &desktop_follow_candidate_)',
  },
  {
    name: 'remove real-display hotplug preference',
    contract: 'real-display hotplug preference',
    path: 'native/windows-remote-desktop/worker_policy.cc',
    needle: '!preferred->imcodes_virtual || real_available == candidates.end()',
  },
  {
    name: 'remove runtime Authenticode verification',
    contract: 'signed Windows worker launch and driver copy boundary',
    path: 'src/node/remote-desktop-worker-host.ts',
    needle: 'verifyRemoteDesktopWorkerArtifactForLaunch',
  },
  {
    name: 'remove copied driver-package verification',
    contract: 'signed Windows worker launch and driver copy boundary',
    path: 'src/node/self-upgrade.ts',
    needle: '& $verifyRemoteDesktopArtifactSet $pendingRemoteDesktop',
  },
  {
    name: 'remove process-level encoder fuse',
    contract: 'sticky hardware fallback and null-safe encoder drain',
    path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
    needle: 'DisqualifyHardwareEncoderForProcess();',
  },
  {
    name: 'remove post-drain null guard',
    contract: 'sticky hardware fallback and null-safe encoder drain',
    path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
    needle: 'if (transform_)\n      transform_->ProcessMessage(MFT_MESSAGE_NOTIFY_END_STREAMING, 0);',
  },
  {
    name: 'restore synchronous pipe ACL wait',
    contract: 'nonblocking named-pipe ACL before active-user launch',
    path: 'src/node/windows-user-session.ts',
    needle: 'return new Promise((resolve, reject) => {',
  },
  {
    name: 'remove DWM restart observation',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/local_indicator.cc',
    needle: 'case WM_DWMCOMPOSITIONCHANGED:',
  },
  {
    name: 'remove DWM media-reset dispatch',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/local_indicator.cc',
    needle: 'environment_changed_(kEnvironmentCompositionChanged);',
  },
  {
    name: 'remove topology stabilization debounce',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'AdvanceTopologyRefreshDebounce(topology_refresh_requested,',
  },
  {
    name: 'remove bounded native worker teardown',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'TerminateProcess(GetCurrentProcess(), 15);',
  },
  {
    name: 'remove active DWM process restart detection',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'AdvanceCompositorProcessGeneration(',
  },
  {
    name: 'remove bounded DWM recovery teardown',
    contract: 'display-stack reset and bounded worker recovery',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'TerminateProcess(GetCurrentProcess(), 16);',
  },
  {
    name: 'restore normalized pointer movement on the production path',
    contract: 'exact selected-display pointer positioning',
    path: 'native/windows-remote-desktop/input_injector.cc',
    needle: 'if (move_pointer_) return move_pointer_(pixel_x, pixel_y);',
  },
  {
    name: 'remove exact interactive-desktop pointer dispatch',
    contract: 'exact selected-display pointer positioning',
    path: 'native/windows-remote-desktop/local_indicator.cc',
    needle: 'SetCursorPos(request->x, request->y) == TRUE',
  },
  {
    name: 'remove empty-topology grace helper declaration',
    contract: 'bounded empty-topology grace under transient DXGI dips',
    path: 'native/windows-remote-desktop/worker_policy.h',
    needle: 'kEmptyTopologyGraceTicks',
  },
  {
    name: 'remove empty-topology grace wiring in worker_main',
    contract: 'bounded empty-topology grace under transient DXGI dips',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'AdvanceEmptyTopologyConsecutive(&empty_topology_ticks_)',
  },
  {
    name: 'restore hard-fail on transient empty topology in peer_session',
    contract: 'bounded empty-topology grace under transient DXGI dips',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'if (displays.empty()) return true;',
  },
];

contracts.push({
  // Measured on a real node: with one non-overlapped handle serving both
  // directions, Windows made every frame the worker emits wait for the daemon's
  // next message, so a fresh session advanced one lease renewal per hop --
  // topology after five seconds, input accepted after ten, and hover motion
  // stranded on the signalling thread in between.
  name: 'worker IPC writes never wait on the pending read',
  guards: [
    {
      path: 'native/windows-remote-desktop/pipe_ipc.cc',
      needle: 'FILE_FLAG_OVERLAPPED',
    },
    {
      path: 'native/windows-remote-desktop/pipe_ipc.cc',
      needle: 'GetOverlappedResult',
    },
    {
      path: 'native/windows-remote-desktop/worker_main.cc',
      needle: 'pipe_channel.Read(',
    },
  ],
});

contracts.push({
  name: 'Windows encoder factory is deterministically session-bound',
  guards: [
    {
      path: 'native/windows-remote-desktop/worker_main.cc',
      needle: 'const std::string owned_session_id(session_id);',
    },
    {
      path: 'native/windows-remote-desktop/worker_main.cc',
      needle: 'std::make_unique<MfH264EncoderFactory>(owned_session_id)',
    },
    {
      path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
      needle: 'std::make_unique<MfH264Encoder>(\n                   HardwareEncoderAllowedByEnvironment(), session_id_)',
    },
    {
      path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
      needle: 'encoder->session_id() != session_id',
    },
  ],
});

mutations.push(
  {
    name: 'drop the per-session encoder factory identity',
    contract: 'Windows encoder factory is deterministically session-bound',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'std::make_unique<MfH264EncoderFactory>(owned_session_id)',
  },
  {
    name: 'restore preset-based encoder lookup',
    contract: 'Windows encoder factory is deterministically session-bound',
    path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
    needle: 'encoder->session_id() != session_id',
  },
);

contracts.push({
  // A Windows worker creates one encoder per PeerConnection.  Quality
  // telemetry and preference updates therefore cannot use a single active
  // pointer or a process-global selection as a peer liveness decision.
  name: 'Windows multi-peer quality state cannot terminate a healthy peer',
  guards: [
    {
      path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
      needle: 'std::set<MfH264Encoder*> g_active_encoders;',
    },
    {
      path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
      needle: 'g_active_encoders.insert(this);',
    },
    {
      path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
      needle: 'g_active_encoders.erase(this);',
    },
    {
      path: 'native/windows-remote-desktop/peer_session.cc',
      needle: 'EvaluateMfH264QualityDecision',
    },
    {
      path: 'native/windows-remote-desktop/peer_session.cc',
      needle: 'transport_core_.diagnostics();',
    },
    {
      path: 'native/windows-remote-desktop/peer_session.cc',
      needle: 'transport_diagnostics.quality.value_or',
    },
  ],
});

contracts.push({
  // Capture ownership is reference counted, input release is scoped to one
  // session, and liveness/relay policy live on each transport core. These
  // shared paths must remain independent while encoder quality is repaired.
  name: 'Windows shared capture and transport state stays per peer',
  guards: [
    {
      path: 'native/windows-remote-desktop/worker_main.cc',
      needle: '++found->second.references;',
    },
    {
      path: 'native/windows-remote-desktop/worker_main.cc',
      needle: 'if (found->second.references == 0)',
    },
    {
      path: 'native/windows-remote-desktop/peer_session.cc',
      needle: 'input_->ReleaseOwner(authority_.session_id)',
    },
    {
      path: 'native/remote-desktop-common/transport_session_core.cc',
      needle: 'last_activity_monotonic_ms_ = now.monotonic_ms;',
    },
    {
      path: 'native/remote-desktop-common/transport_session_core.cc',
      needle: 'authority_.relay_bitrate_cap_bps',
      minimum: 2,
    },
  ],
});

mutations.push({
  name: 'opening the daemon pipe without overlapped I/O',
  contract: 'worker IPC writes never wait on the pending read',
  path: 'native/windows-remote-desktop/pipe_ipc.cc',
  needle: 'FILE_FLAG_OVERLAPPED',
});

mutations.push(
  {
    name: 'restore the single active Windows encoder pointer',
    contract: 'Windows multi-peer quality state cannot terminate a healthy peer',
    path: 'native/windows-remote-desktop/mf_h264_encoder.cc',
    needle: 'std::set<MfH264Encoder*> g_active_encoders;',
  },
  {
    name: 'restore global diagnostics as the peer quality authority',
    contract: 'Windows multi-peer quality state cannot terminate a healthy peer',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'EvaluateMfH264QualityDecision',
  },
  {
    name: 'restore cross-peer quality reporting',
    contract: 'Windows multi-peer quality state cannot terminate a healthy peer',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'transport_diagnostics.quality.value_or',
  },
);

mutations.push(
  {
    name: 'drop capture reference accounting',
    contract: 'Windows shared capture and transport state stays per peer',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: '++found->second.references;',
  },
  {
    name: 'tear down a shared capture source while another peer owns it',
    contract: 'Windows shared capture and transport state stays per peer',
    path: 'native/windows-remote-desktop/worker_main.cc',
    needle: 'if (found->second.references == 0)',
  },
  {
    name: 'release input owned by a different peer',
    contract: 'Windows shared capture and transport state stays per peer',
    path: 'native/windows-remote-desktop/peer_session.cc',
    needle: 'input_->ReleaseOwner(authority_.session_id)',
  },
  {
    name: 'collapse heartbeat activity to a worker-global timestamp',
    contract: 'Windows shared capture and transport state stays per peer',
    path: 'native/remote-desktop-common/transport_session_core.cc',
    needle: 'last_activity_monotonic_ms_ = now.monotonic_ms;',
  },
  {
    name: 'drop per-peer relay ceiling enforcement',
    contract: 'Windows shared capture and transport state stays per peer',
    path: 'native/remote-desktop-common/transport_session_core.cc',
    needle: 'authority_.relay_bitrate_cap_bps',
  },
);

// Method selection is AST-based: an unrelated method, comment or string with
// a method name cannot satisfy a caller guard. Phase bounds distinguish the two
// identical refresh calls so deleting one cannot borrow the other one's match.
function guardRange(source: string, guard: Guard): [number, number] | null {
  let start = 0;
  let end = source.length;
  if (guard.method) {
    const file = ts.createSourceFile('router.ts', source, ts.ScriptTarget.Latest, true);
    const router = file.statements.find((node): node is ts.ClassDeclaration => (
      ts.isClassDeclaration(node) && node.name?.text === 'RemoteDesktopRouter'
    ));
    const method = router?.members.find((node): node is ts.MethodDeclaration => (
      ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === guard.method
    ));
    if (!method?.body) return null;
    start = method.body.getStart(file);
    end = method.body.getEnd();
  }
  if (guard.after) {
    const offset = source.slice(start, end).indexOf(guard.after);
    if (offset < 0) return null;
    start += offset + guard.after.length;
  }
  if (guard.before) {
    const offset = source.slice(start, end).indexOf(guard.before);
    if (offset < 0) return null;
    end = start + offset;
  }
  return [start, end];
}

function contractHolds(contract: Contract, sources: Sources): boolean {
  return contract.guards.every((guard) => {
    const source = sources[guard.path];
    const range = guardRange(source, guard);
    return range !== null
      && occurrences(source.slice(...range), guard.needle) >= (guard.minimum ?? 1);
  });
}

describe('remote desktop load-bearing mutation guards', () => {
  const sources = loadSources();

  it.each(contracts)('keeps $name wired in production', (contract) => {
    expect(contractHolds(contract, sources)).toBe(true);
  });

  it.each(mutations)('$name makes its contract fail', (mutation) => {
    const contract = contracts.find((candidate) => candidate.name === mutation.contract);
    expect(contract).toBeDefined();
    const source = sources[mutation.path];
    const range = guardRange(source, mutation);
    expect(range).not.toBeNull();
    const [start, end] = range!;
    expect(source.slice(start, end)).toContain(mutation.needle);
    const mutatedSources = {
      ...sources,
      [mutation.path]: source.slice(0, start)
        + source.slice(start, end).split(mutation.needle).join('') + source.slice(end),
    };
    expect(contractHolds(contract!, mutatedSources)).toBe(false);
  });

  it('never clears the per-instance hardware fuse during InitEncode', () => {
    const encoder = sources['native/windows-remote-desktop/mf_h264_encoder.cc'];
    const init = encoder.slice(encoder.indexOf('int MfH264Encoder::InitEncode'), encoder.indexOf('int32_t MfH264Encoder::RegisterEncodeCompleteCallback'));
    expect(init).not.toContain('hardware_disqualified_ = false');
  });

  it('keeps the current video track during a transient display-source replacement failure', () => {
    const peer = sources['native/windows-remote-desktop/peer_session.cc'];
    const refresh = peer.slice(
      peer.indexOf('bool PeerSession::RefreshDisplays'),
      peer.indexOf('void PeerSession::OnDataChannel'),
    );
    expect(refresh).not.toContain('SetTrack(nullptr)');
    expect(refresh).toContain('if (!video_sender) return true;');
    const helperStart = refresh.indexOf('const auto remember_released_target');
    const helperEnd = refresh.indexOf('const std::string expected_key');
    expect(helperStart).toBeGreaterThan(-1);
    expect(helperEnd).toBeGreaterThan(helperStart);
    const helper = refresh.slice(helperStart, helperEnd);
    expect(helper).toContain('return true;');
    expect(refresh).toContain('if (!next_source) return remember_released_target();');
    const acquireIndex = refresh.indexOf('auto next_source = acquire_matching();');
    const setTrackIndex = refresh.indexOf('video_sender->SetTrack(next_track.get())');
    expect(acquireIndex).toBeGreaterThan(-1);
    expect(setTrackIndex).toBeGreaterThan(-1);
    expect(acquireIndex).toBeLessThan(setTrackIndex);
  });

  it('keeps raw blocking pipe I/O out of the worker signalling path', () => {
    const worker = sources['native/windows-remote-desktop/worker_main.cc'];
    // The signalling thread emits every status, topology and ICE frame. A plain
    // WriteFile on the daemon pipe parks it until the daemon happens to speak.
    expect(worker).not.toContain('WriteFile(pipe');
    expect(worker).not.toContain('ReadFile(pipe,');
    const channel = sources['native/windows-remote-desktop/pipe_ipc.cc'];
    expect(channel).toContain('GetOverlappedResult');
    // Separate events, or the two directions would still serialise on one.
    expect(channel).toContain('overlapped.hEvent = write_event_;');
    expect(channel).toContain('overlapped.hEvent = read_event_;');
  });

  it('never invokes icacls synchronously on the remote-desktop daemon event loop', () => {
    expect(sources['src/node/windows-user-session.ts']).not.toContain('execFileSync');
    expect(sources['src/node/remote-desktop-worker-host.ts']).not.toContain('allowWindowsNamedPipeClientsSync');
  });

  it('keeps macOS unlock_state_ single-threaded inside the worker loop, never mutated from terminal callbacks', () => {
    const worker = sources['native/macos-remote-desktop/macos_remote_desktop_worker_main.mm'];
    const onTerminal = worker.slice(
      worker.indexOf('void WorkerTransportSink::OnTerminal('),
      worker.indexOf('void WorkerTransportSink::SignalTerminal('),
    );
    const signalTerminal = worker.slice(
      worker.indexOf('void WorkerTransportSink::SignalTerminal('),
      worker.indexOf('void WorkerTransportSink::OnSessionTerminal('),
    );
    const onSessionTerminal = worker.slice(
      worker.indexOf('void WorkerTransportSink::OnSessionTerminal('),
      worker.indexOf('WorkerTransportSink::WorkerTransportSink()'),
    );
    for (const slice of [onTerminal, signalTerminal, onSessionTerminal]) {
      expect(slice).not.toContain('unlock_state_');
      expect(slice).not.toContain('CancelPending');
    }
    const retireLoop = worker.slice(
      worker.indexOf('const auto retire_ended_routes'),
      worker.indexOf('for (WorkerRoute* route : routes.live())\n      route->sink->DrainEvents();'),
    );
    expect(retireLoop).toContain('route->sink->CancelPendingUnlock()');
    const unlockReplyDispatch = worker.slice(
      worker.indexOf('if (macos::ClassifyHostFrame(frame) == macos::HostFrameKind::kUnlockReply)'),
      worker.indexOf('WipeString(&reply.sign_in_base64url);'),
    );
    expect(unlockReplyDispatch).toContain('if (route->sink->terminal())');
    expect(unlockReplyDispatch).toContain('route->sink->CancelPendingUnlock()');
  });

  it('forwards dynamic capture FPS across LinuxNativeCaptureAdapter and NativeVideoSourceLease seams', () => {
    const interfaces = sources['native/remote-desktop-common/platform_interfaces.h'];
    expect(interfaces).toMatch(/class NativeVideoSourceLease \{[\s\S]*?virtual void SetTargetFps\(int fps\) \{ \(void\)fps; \}/);

    const winAdapters = sources['native/windows-remote-desktop/windows_platform_adapters.cc'];
    expect(winAdapters).toMatch(/class WindowsDxgiCaptureSourceLease final[\s\S]*?void SetTargetFps\(int fps\) override \{[\s\S]{0,80}source_->SetTargetFps\(fps\);/);

    const linuxHeader = sources['native/linux-remote-desktop/linux_native_video_source.h'];
    const linuxSource = sources['native/linux-remote-desktop/linux_native_video_source.cc'];
    expect(linuxHeader).toMatch(/class LinuxNativeCaptureAdapter final[\s\S]*?bool SetFrameRate\(std::uint32_t fps\);/);
    expect(linuxSource).toMatch(/bool LinuxNativeCaptureAdapter::SetFrameRate\(std::uint32_t fps\) \{\s*return capture_\.SetFrameRate\(fps\);\s*\}/);
  });
});
