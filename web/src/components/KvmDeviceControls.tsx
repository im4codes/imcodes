import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'preact/hooks';
import { createPortal } from 'preact/compat';
import { useTranslation } from 'react-i18next';
import {
  KVM_ATX_ACTION,
  KVM_ERROR,
  KVM_MSD_ACTION,
  KVM_MSD_DRIVE_MODE,
  isValidKvmMsdImageUrl,
  type KvmAtxAction,
  type KvmAtxResponseMessage,
  type KvmMsdAction,
  type KvmMsdDriveMode,
  type KvmMsdResponseMessage,
} from '@shared/kvm.js';
import {
  REMOTE_DESKTOP_OVERLAY_CLASS,
  REMOTE_DESKTOP_POINTER_OVERLAY_CLASS,
} from '../remote-desktop-pointer-overlay.js';
import {
  FILE_UPLOAD_TRANSPORT_MODE,
  isFileUploadCanceled,
  uploadFileWithDirectFallback,
  type FileUploadTransportMode,
} from '../direct-file-transfer.js';
import { isHttpFileRelayDisabledError } from '../upload-error.js';
import type { WsClient } from '../ws-client.js';
import { doesWsMatchRemoteDesktopHost } from '../ws-target-guard.js';
import { formatByteSize } from '../util/byte-size.js';

export const KVM_MSD_IMAGE_ACCEPT = '.iso,.img,.bin,.ima,.vhd,.vhdx,.raw';

export interface KvmMsdLocalUploadState {
  uploading: boolean;
  fileName: string | null;
  sizeBytes: number;
  progress: number;
  transport: FileUploadTransportMode | null;
}

const IDLE_LOCAL_MSD_UPLOAD: KvmMsdLocalUploadState = {
  uploading: false,
  fileName: null,
  sizeBytes: 0,
  progress: 0,
  transport: null,
};

export interface ParsedMsdImage {
  name: string;
  sizeBytes?: number;
  complete?: boolean;
}

export interface ParsedMsdState {
  enabled: boolean;
  connected: boolean;
  activeImage: string | null;
  mode: KvmMsdDriveMode;
  images: ParsedMsdImage[];
  storagePath?: string;
  storageFreeBytes?: number;
  storageSizeBytes?: number;
}

export interface ParsedAtxState {
  enabled: boolean;
  powerLed: boolean | null;
  hddLed: boolean | null;
  powerWired: boolean;
  resetWired: boolean;
}

export function parseKvmMsdState(raw: unknown): ParsedMsdState {
  const empty: ParsedMsdState = {
    enabled: true,
    connected: false,
    activeImage: null,
    mode: KVM_MSD_DRIVE_MODE.CDROM,
    images: [],
  };
  if (!raw || typeof raw !== 'object') return empty;
  const obj = raw as Record<string, unknown>;
  const root = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
  const drive = (root.drive && typeof root.drive === 'object' ? root.drive : null) as Record<string, unknown> | null;
  const storage = (root.storage && typeof root.storage === 'object' ? root.storage : null) as Record<string, unknown> | null;

  const connected = typeof drive?.connected === 'boolean'
    ? drive.connected
    : (typeof root.connected === 'boolean' ? root.connected : false);

  const rawImage = drive?.image ?? root.image;
  let activeImage: string | null = null;
  if (typeof rawImage === 'string' && rawImage.trim()) {
    activeImage = rawImage.trim();
  } else if (rawImage && typeof rawImage === 'object') {
    const imgObj = rawImage as Record<string, unknown>;
    const candidate = typeof imgObj.name === 'string'
      ? imgObj.name
      : (typeof imgObj.image === 'string' ? imgObj.image : '');
    if (candidate.trim()) activeImage = candidate.trim();
  }

  const cdromFlag = drive?.cdrom ?? root.cdrom;
  const rawMode = root.mode ?? drive?.mode;
  const mode: KvmMsdDriveMode = rawMode === KVM_MSD_DRIVE_MODE.FLASH || cdromFlag === false
    ? KVM_MSD_DRIVE_MODE.FLASH
    : KVM_MSD_DRIVE_MODE.CDROM;

  const images: ParsedMsdImage[] = [];
  const rawImages = storage?.images ?? root.images;
  if (Array.isArray(rawImages)) {
    for (const item of rawImages) {
      if (typeof item === 'string' && item.trim()) {
        images.push({ name: item.trim() });
      } else if (item && typeof item === 'object') {
        const entry = item as Record<string, unknown>;
        const name = typeof entry.name === 'string' ? entry.name : (typeof entry.image === 'string' ? entry.image : '');
        if (name.trim()) {
          images.push({
            name: name.trim(),
            ...(typeof entry.size === 'number' ? { sizeBytes: entry.size } : {}),
            ...(typeof entry.complete === 'boolean' ? { complete: entry.complete } : {}),
          });
        }
      }
    }
  } else if (rawImages && typeof rawImages === 'object') {
    for (const [name, meta] of Object.entries(rawImages as Record<string, unknown>)) {
      if (!name.trim()) continue;
      const m = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
      images.push({
        name: name.trim(),
        ...(typeof m.size === 'number' ? { sizeBytes: m.size } : {}),
        ...(typeof m.complete === 'boolean' ? { complete: m.complete } : {}),
      });
    }
  }

  const storagePath = typeof storage?.path === 'string' && storage.path.trim()
    ? storage.path.trim()
    : undefined;

  return {
    enabled: root.enabled !== false,
    connected,
    activeImage,
    mode,
    images,
    ...(storagePath ? { storagePath } : {}),
    ...(typeof storage?.free === 'number' ? { storageFreeBytes: storage.free } : {}),
    ...(typeof storage?.size === 'number' ? { storageSizeBytes: storage.size } : {}),
  };
}

export function parseKvmAtxState(raw: unknown): ParsedAtxState {
  if (!raw || typeof raw !== 'object') {
    return { enabled: true, powerLed: null, hddLed: null, powerWired: true, resetWired: true };
  }
  const obj = raw as Record<string, unknown>;
  const root = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as Record<string, unknown>;
  const leds = (root.leds && typeof root.leds === 'object' ? root.leds : null) as Record<string, unknown> | null;
  const wired = (root.wired && typeof root.wired === 'object' ? root.wired : null) as Record<string, unknown> | null;
  return {
    enabled: root.enabled !== false,
    powerLed: typeof leds?.power === 'boolean' ? leds.power : null,
    hddLed: typeof leds?.hdd === 'boolean' ? leds.hdd : null,
    powerWired: wired?.power !== false,
    resetWired: wired?.reset !== false,
  };
}

export function formatKvmErrorMessage(
  errorCode: string | null | undefined,
  fallbackMessage: string | null | undefined,
  defaultKey: string,
  t: (key: string, opts?: Record<string, unknown>) => string,
): string {
  switch (errorCode) {
    case KVM_ERROR.MSD_UNAVAILABLE_NON_OTG:
      return t('kvm.msd_non_otg_hint');
    case KVM_ERROR.AUTH_FAILED:
      return t('kvm.err_auth_failed');
    case KVM_ERROR.BACKEND_UNREACHABLE:
      return t('kvm.err_backend_unreachable');
    case KVM_ERROR.WEBRTC_SESSION_REQUIRED:
      return t('kvm.err_webrtc_session_required');
    case KVM_ERROR.CAPTURE_DEVICE_NOT_FOUND:
      return t('kvm.err_capture_device_not_found');
    case KVM_ERROR.NO_SIGNAL:
      return t('kvm.err_no_signal');
    case KVM_ERROR.ATX_UNAVAILABLE: {
      const detail = fallbackMessage?.trim();
      return detail && detail !== errorCode ? detail : t('kvm.atx_unavailable_hint');
    }
    case KVM_ERROR.HID_UNAVAILABLE:
      return t('kvm.err_hid_unavailable');
    default:
      return fallbackMessage ?? errorCode ?? t(defaultKey);
  }
}

export interface KvmMsdActionParams {
  action: KvmMsdAction;
  image?: string;
  url?: string;
  mode?: KvmMsdDriveMode;
}

export interface UseKvmDeviceControlsOptions {
  serverId: string;
  accountUserId?: string | null;
  ws?: WsClient | null;
  msdAllowedByDevice: boolean;
  atxAllowedByDevice: boolean;
  surfaceOperable: boolean;
  connected: boolean;
  connectionGeneration: number;
  sendMsdAction: (params: KvmMsdActionParams) => Promise<KvmMsdResponseMessage>;
  sendAtxAction: (action: KvmAtxAction) => Promise<KvmAtxResponseMessage>;
  onToast?: (text: string) => void;
}

export function useKvmDeviceControls({
  serverId,
  accountUserId = null,
  ws = null,
  msdAllowedByDevice,
  atxAllowedByDevice,
  surfaceOperable,
  connected,
  connectionGeneration,
  sendMsdAction,
  sendAtxAction,
  onToast,
}: UseKvmDeviceControlsOptions) {
  const { t } = useTranslation();
  const [msdDrawerOpen, setMsdDrawerOpen] = useState(false);
  const [atxMenuOpen, setAtxMenuOpen] = useState(false);
  const [atxConfirmAction, setAtxConfirmAction] = useState<KvmAtxAction | null>(null);
  const [msdState, setMsdState] = useState<ParsedMsdState | null>(null);
  const [msdBusy, setMsdBusy] = useState(false);
  const [msdError, setMsdError] = useState<string | null>(null);
  const [msdErrorCode, setMsdErrorCode] = useState<string | null>(null);
  const [msdUrlInput, setMsdUrlInput] = useState('');
  const [msdImageNameInput, setMsdImageNameInput] = useState('');
  const [atxState, setAtxState] = useState<ParsedAtxState | null>(null);
  const [atxBusy, setAtxBusy] = useState(false);
  const [atxError, setAtxError] = useState<string | null>(null);
  const [localUpload, setLocalUpload] = useState<KvmMsdLocalUploadState>(IDLE_LOCAL_MSD_UPLOAD);
  const atxTriggerRef = useRef<HTMLButtonElement | null>(null);

  const msdOpSeqRef = useRef(0);
  const atxOpSeqRef = useRef(0);
  const localUploadSeqRef = useRef(0);
  const localUploadAbortRef = useRef<AbortController | null>(null);
  const latestMsdStateRef = useRef<ParsedMsdState | null>(null);
  latestMsdStateRef.current = msdState;
  const latestCtxRef = useRef({
    serverId,
    accountUserId,
    ws,
    connectionGeneration,
    sendMsdAction,
    sendAtxAction,
  });
  latestCtxRef.current = {
    serverId,
    accountUserId,
    ws,
    connectionGeneration,
    sendMsdAction,
    sendAtxAction,
  };

  useEffect(() => {
    if (!surfaceOperable) {
      msdOpSeqRef.current += 1;
      atxOpSeqRef.current += 1;
      setMsdBusy(false);
      setAtxBusy(false);
      setAtxMenuOpen(false);
      setAtxConfirmAction(null);
    }
  }, [surfaceOperable]);

  useEffect(() => {
    msdOpSeqRef.current += 1;
    atxOpSeqRef.current += 1;
    localUploadSeqRef.current += 1;
    localUploadAbortRef.current?.abort();
    localUploadAbortRef.current = null;
    setLocalUpload(IDLE_LOCAL_MSD_UPLOAD);
    setMsdBusy(false);
    setAtxBusy(false);
    setMsdState(null);
    setMsdError(null);
    setMsdErrorCode(null);
    setAtxState(null);
    setAtxError(null);
    setAtxMenuOpen(false);
    setAtxConfirmAction(null);
  }, [serverId]);

  useEffect(() => () => {
    localUploadSeqRef.current += 1;
    localUploadAbortRef.current?.abort();
    localUploadAbortRef.current = null;
  }, []);

  useEffect(() => {
    if (!atxAllowedByDevice) {
      setAtxConfirmAction(null);
    }
  }, [atxAllowedByDevice]);

  const resetForReconnect = useCallback(() => {
    msdOpSeqRef.current += 1;
    atxOpSeqRef.current += 1;
    setMsdBusy(false);
    setAtxBusy(false);
    setMsdError(null);
    setAtxError(null);
  }, []);

  const refreshMsd = useCallback(async () => {
    if (!msdAllowedByDevice) return;
    const expectedServerId = serverId;
    const expectedConnGen = connectionGeneration;
    const opSeq = ++msdOpSeqRef.current;
    setMsdBusy(true);
    setMsdError(null);
    setMsdErrorCode(null);
    try {
      const res = await latestCtxRef.current.sendMsdAction({ action: KVM_MSD_ACTION.LIST });
      if (
        msdOpSeqRef.current !== opSeq
        || latestCtxRef.current.serverId !== expectedServerId
        || latestCtxRef.current.connectionGeneration !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        setMsdState(parseKvmMsdState(res.result));
      } else {
        setMsdErrorCode(res.error ?? null);
        setMsdError(formatKvmErrorMessage(res.error, res.message, 'kvm.msd_failed', t));
      }
    } catch (err) {
      if (
        msdOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setMsdError(err instanceof Error ? err.message : t('kvm.msd_failed'));
      }
    } finally {
      if (
        msdOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setMsdBusy(false);
      }
    }
  }, [connectionGeneration, msdAllowedByDevice, serverId, t]);

  const runMsdAction = useCallback(async (params: KvmMsdActionParams) => {
    if (!msdAllowedByDevice) return;
    const expectedServerId = serverId;
    const expectedConnGen = connectionGeneration;
    const opSeq = ++msdOpSeqRef.current;
    setMsdBusy(true);
    setMsdError(null);
    setMsdErrorCode(null);
    try {
      const res = await latestCtxRef.current.sendMsdAction(params);
      if (
        msdOpSeqRef.current !== opSeq
        || latestCtxRef.current.serverId !== expectedServerId
        || latestCtxRef.current.connectionGeneration !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        const parsed = parseKvmMsdState(res.result);
        if (params.action === KVM_MSD_ACTION.LIST || params.action === KVM_MSD_ACTION.STATUS || parsed.images.length > 0 || parsed.connected) {
          setMsdState(parsed);
        }
        if (params.action === KVM_MSD_ACTION.UPLOAD_URL || params.action === KVM_MSD_ACTION.BIND) {
          setMsdUrlInput('');
          setMsdImageNameInput('');
        }
        await refreshMsd();
      } else {
        setMsdErrorCode(res.error ?? null);
        setMsdError(formatKvmErrorMessage(res.error, res.message, 'kvm.msd_failed', t));
      }
    } catch (err) {
      if (
        msdOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setMsdError(err instanceof Error ? err.message : t('kvm.msd_failed'));
      }
    } finally {
      if (
        msdOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setMsdBusy(false);
      }
    }
  }, [connectionGeneration, msdAllowedByDevice, refreshMsd, serverId, t]);

  const refreshAtx = useCallback(async () => {
    if (!surfaceOperable || !atxAllowedByDevice) return;
    const expectedServerId = serverId;
    const expectedConnGen = connectionGeneration;
    const opSeq = ++atxOpSeqRef.current;
    setAtxBusy(true);
    setAtxError(null);
    try {
      const res = await latestCtxRef.current.sendAtxAction(KVM_ATX_ACTION.STATUS);
      if (
        atxOpSeqRef.current !== opSeq
        || latestCtxRef.current.serverId !== expectedServerId
        || latestCtxRef.current.connectionGeneration !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) setAtxState(parseKvmAtxState(res.result));
      else setAtxError(formatKvmErrorMessage(res.error, res.message, 'kvm.atx_failed', t));
    } catch (err) {
      if (
        atxOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setAtxError(err instanceof Error ? err.message : t('kvm.atx_failed'));
      }
    } finally {
      if (
        atxOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setAtxBusy(false);
      }
    }
  }, [atxAllowedByDevice, connectionGeneration, serverId, surfaceOperable, t]);

  const runAtxAction = useCallback(async (action: KvmAtxAction) => {
    if (!surfaceOperable || !atxAllowedByDevice || !connected) return;
    const expectedServerId = serverId;
    const expectedConnGen = connectionGeneration;
    const opSeq = ++atxOpSeqRef.current;
    setAtxBusy(true);
    setAtxError(null);
    setAtxConfirmAction(null);
    try {
      const res = await latestCtxRef.current.sendAtxAction(action);
      if (
        atxOpSeqRef.current !== opSeq
        || latestCtxRef.current.serverId !== expectedServerId
        || latestCtxRef.current.connectionGeneration !== expectedConnGen
      ) {
        return;
      }
      if (res.ok) {
        onToast?.(t(`kvm.atx_done_${action}`));
        await refreshAtx();
      } else {
        setAtxError(formatKvmErrorMessage(res.error, res.message, 'kvm.atx_failed', t));
      }
    } catch (err) {
      if (
        atxOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setAtxError(err instanceof Error ? err.message : t('kvm.atx_failed'));
      }
    } finally {
      if (
        atxOpSeqRef.current === opSeq
        && latestCtxRef.current.serverId === expectedServerId
        && latestCtxRef.current.connectionGeneration === expectedConnGen
      ) {
        setAtxBusy(false);
      }
    }
  }, [atxAllowedByDevice, connected, connectionGeneration, onToast, refreshAtx, serverId, surfaceOperable, t]);

  const toggleMsdDrawer = useCallback(() => {
    setAtxMenuOpen(false);
    setAtxConfirmAction(null);
    setMsdDrawerOpen((prev) => {
      const next = !prev;
      if (next && msdAllowedByDevice && surfaceOperable) {
        void refreshMsd();
      }
      return next;
    });
  }, [msdAllowedByDevice, refreshMsd, surfaceOperable]);

  const toggleAtxMenu = useCallback(() => {
    setMsdDrawerOpen(false);
    setAtxMenuOpen((prev) => {
      const next = !prev;
      setAtxConfirmAction(null);
      if (next && atxAllowedByDevice && surfaceOperable) {
        void refreshAtx();
      }
      return next;
    });
  }, [atxAllowedByDevice, refreshAtx, surfaceOperable]);

  const cancelLocalMsdUpload = useCallback(() => {
    localUploadSeqRef.current += 1;
    localUploadAbortRef.current?.abort();
    localUploadAbortRef.current = null;
    setLocalUpload(IDLE_LOCAL_MSD_UPLOAD);
  }, []);

  const startLocalMsdUpload = useCallback(async (file: File) => {
    if (!msdAllowedByDevice || !surfaceOperable) return;
    if (!file || !file.name.trim()) return;
    const destinationDirectory = latestMsdStateRef.current?.storagePath;
    if (!destinationDirectory) return;
    if (localUploadAbortRef.current) return;

    const expectedServerId = serverId;
    const uploadSeq = ++localUploadSeqRef.current;
    const controller = new AbortController();
    localUploadAbortRef.current = controller;
    setMsdError(null);
    setMsdErrorCode(null);
    setLocalUpload({
      uploading: true,
      fileName: file.name,
      sizeBytes: file.size,
      progress: 0,
      transport: FILE_UPLOAD_TRANSPORT_MODE.CONNECTING,
    });
    try {
      const activeWs = latestCtxRef.current.ws;
      const initiatedAccountUserId = latestCtxRef.current.accountUserId?.trim() || null;
      await uploadFileWithDirectFallback({
        ws: doesWsMatchRemoteDesktopHost(
          activeWs,
          expectedServerId,
          initiatedAccountUserId,
          null,
        ) ? activeWs : null,
        serverId: expectedServerId,
        accountUserId: initiatedAccountUserId,
        file,
        destinationDirectory,
        signal: controller.signal,
        onProgress: (pct) => {
          if (
            localUploadSeqRef.current !== uploadSeq
            || latestCtxRef.current.serverId !== expectedServerId
          ) {
            return;
          }
          const clamped = Number.isFinite(pct) ? Math.max(0, Math.min(100, Math.round(pct))) : 0;
          setLocalUpload((prev) => (prev.uploading ? { ...prev, progress: clamped } : prev));
        },
        onMode: (transport) => {
          if (
            localUploadSeqRef.current !== uploadSeq
            || latestCtxRef.current.serverId !== expectedServerId
          ) {
            return;
          }
          setLocalUpload((prev) => (prev.uploading ? { ...prev, transport } : prev));
        },
      });
      if (
        localUploadSeqRef.current !== uploadSeq
        || latestCtxRef.current.serverId !== expectedServerId
      ) {
        return;
      }
      localUploadAbortRef.current = null;
      setLocalUpload(IDLE_LOCAL_MSD_UPLOAD);
      onToast?.(t('kvm.msd_local_upload_done', { name: file.name }));
      await refreshMsd();
    } catch (err) {
      if (
        localUploadSeqRef.current !== uploadSeq
        || latestCtxRef.current.serverId !== expectedServerId
      ) {
        return;
      }
      if (isFileUploadCanceled(err) || controller.signal.aborted) {
        setLocalUpload(IDLE_LOCAL_MSD_UPLOAD);
        return;
      }
      setMsdError(
        isHttpFileRelayDisabledError(err)
          ? t('upload.http_file_relay_disabled')
          : t('kvm.msd_local_upload_failed'),
      );
    } finally {
      if (localUploadAbortRef.current === controller) {
        localUploadAbortRef.current = null;
      }
      if (
        localUploadSeqRef.current === uploadSeq
        && latestCtxRef.current.serverId === expectedServerId
      ) {
        setLocalUpload(IDLE_LOCAL_MSD_UPLOAD);
      }
    }
  }, [msdAllowedByDevice, onToast, refreshMsd, serverId, surfaceOperable, t]);

  return {
    msdDrawerOpen,
    setMsdDrawerOpen,
    atxMenuOpen,
    setAtxMenuOpen,
    atxConfirmAction,
    setAtxConfirmAction,
    msdState,
    setMsdState,
    msdBusy,
    msdError,
    setMsdError,
    msdErrorCode,
    setMsdErrorCode,
    msdUrlInput,
    setMsdUrlInput,
    msdImageNameInput,
    setMsdImageNameInput,
    localUpload,
    startLocalMsdUpload,
    cancelLocalMsdUpload,
    atxState,
    setAtxState,
    atxBusy,
    atxError,
    setAtxError,
    atxTriggerRef,
    msdOpSeqRef,
    atxOpSeqRef,
    resetForReconnect,
    refreshMsd,
    runMsdAction,
    refreshAtx,
    runAtxAction,
    toggleMsdDrawer,
    toggleAtxMenu,
  };
}

export interface KvmAtxPopoverProps {
  open: boolean;
  surfaceOperable: boolean;
  atxAllowedByDevice: boolean;
  atxTriggerRef: { current: HTMLButtonElement | null };
  atxState: ParsedAtxState | null;
  atxBusy: boolean;
  atxError: string | null;
  atxConfirmAction: KvmAtxAction | null;
  setAtxConfirmAction: (action: KvmAtxAction | null) => void;
  onClose: () => void;
  onRefresh: () => void;
  onRunAction: (action: KvmAtxAction) => void;
}

const KVM_ATX_POPOVER_MARGIN_PX = 8;
const KVM_ATX_POPOVER_GAP_PX = 6;
const KVM_ATX_POPOVER_DEFAULT_WIDTH_PX = 340;
const KVM_ATX_POPOVER_DEFAULT_HEIGHT_PX = 160;

export function computeKvmAtxPopoverPosition(
  triggerRect: Pick<DOMRect, 'left' | 'right' | 'top' | 'bottom'> | null | undefined,
  popoverWidth: number,
  popoverHeight: number,
  viewportWidth: number,
  viewportHeight: number,
): { top: number; left: number } {
  const safeVw = Number.isFinite(viewportWidth) && viewportWidth > 0 ? viewportWidth : 1280;
  const safeVh = Number.isFinite(viewportHeight) && viewportHeight > 0 ? viewportHeight : 720;
  const effectiveWidth = popoverWidth > 0
    ? popoverWidth
    : Math.min(KVM_ATX_POPOVER_DEFAULT_WIDTH_PX, Math.max(0, safeVw - KVM_ATX_POPOVER_MARGIN_PX * 2));
  const effectiveHeight = popoverHeight > 0 ? popoverHeight : KVM_ATX_POPOVER_DEFAULT_HEIGHT_PX;
  const maxLeft = Math.max(KVM_ATX_POPOVER_MARGIN_PX, safeVw - effectiveWidth - KVM_ATX_POPOVER_MARGIN_PX);
  const maxTop = Math.max(KVM_ATX_POPOVER_MARGIN_PX, safeVh - effectiveHeight - KVM_ATX_POPOVER_MARGIN_PX);
  if (!triggerRect) {
    return {
      top: Math.max(KVM_ATX_POPOVER_MARGIN_PX, Math.min(62, maxTop)),
      left: maxLeft,
    };
  }
  const rawLeft = triggerRect.right - effectiveWidth;
  const left = Math.max(KVM_ATX_POPOVER_MARGIN_PX, Math.min(rawLeft, maxLeft));
  const rawTop = triggerRect.bottom + KVM_ATX_POPOVER_GAP_PX;
  const top = Math.max(KVM_ATX_POPOVER_MARGIN_PX, Math.min(rawTop, maxTop));
  return { top, left };
}

export function KvmAtxPopover({
  open,
  surfaceOperable,
  atxAllowedByDevice,
  atxTriggerRef,
  atxState,
  atxBusy,
  atxError,
  atxConfirmAction,
  setAtxConfirmAction,
  onClose,
  onRefresh,
  onRunAction,
}: KvmAtxPopoverProps) {
  const { t } = useTranslation();
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const measurePos = useCallback(() => {
    const rect = atxTriggerRef.current?.getBoundingClientRect() ?? null;
    const popWidth = popoverRef.current?.offsetWidth ?? 0;
    const popHeight = popoverRef.current?.offsetHeight ?? 0;
    const vw = typeof window !== 'undefined' ? window.innerWidth : 1280;
    const vh = typeof window !== 'undefined' ? window.innerHeight : 720;
    return computeKvmAtxPopoverPosition(rect, popWidth, popHeight, vw, vh);
  }, [atxTriggerRef]);
  const [pos, setPos] = useState<{ top: number; left: number }>(() => measurePos());
  useLayoutEffect(() => {
    if (!open || !surfaceOperable) return;
    const update = () => {
      const next = measurePos();
      setPos((prev) => (prev.top === next.top && prev.left === next.left ? prev : next));
    };
    update();
    window.addEventListener('resize', update);
    window.addEventListener('scroll', update, true);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('scroll', update, true);
    };
  }, [open, surfaceOperable, atxState, atxError, atxConfirmAction, measurePos]);
  if (!open || !surfaceOperable) return null;
  const powerDisabled = atxBusy || atxState?.powerWired === false;
  const resetDisabled = atxBusy || atxState?.resetWired === false;
  const confirmDisabled = atxConfirmAction === KVM_ATX_ACTION.RESET ? resetDisabled : powerDisabled;
  const initialPos = popoverRef.current ? pos : measurePos();
  return createPortal((
    <div
      ref={popoverRef}
      class={`kvm-atx-popover ${REMOTE_DESKTOP_POINTER_OVERLAY_CLASS}`}
      role="dialog"
      aria-label={t('kvm.atx_title')}
      style={{
        position: 'fixed',
        top: `${initialPos.top}px`,
        left: `${initialPos.left}px`,
        right: 'auto',
        zIndex: 10095,
      }}
    >
      <div class="kvm-atx-head">
        <strong>{t('kvm.atx_title')}</strong>
        <button type="button" onClick={onClose}>✕</button>
      </div>
      {!atxAllowedByDevice ? (
        <p class="kvm-unavailable-note">{t('kvm.atx_unavailable_hint')}</p>
      ) : (
        <>
          {atxState && (
            <div class="kvm-atx-leds">
              <span>{t('kvm.atx_power_led')}: {atxState.powerLed === null ? '—' : (atxState.powerLed ? t('kvm.on') : t('kvm.off'))}</span>
              <span>{t('kvm.atx_hdd_led')}: {atxState.hddLed === null ? '—' : (atxState.hddLed ? t('kvm.on') : t('kvm.off'))}</span>
            </div>
          )}
          {atxError && <p class="kvm-error-note" role="alert">{atxError}</p>}
          {atxConfirmAction ? (
            <div class="kvm-atx-confirm">
              <p>{t('kvm.atx_confirm_prompt', { action: t(`kvm.atx_action_${atxConfirmAction}`) })}</p>
              <div class="kvm-atx-confirm-actions">
                <button type="button" disabled={confirmDisabled} onClick={() => { onRunAction(atxConfirmAction); }}>
                  {t('common.confirm')}
                </button>
                <button type="button" disabled={atxBusy} onClick={() => setAtxConfirmAction(null)}>
                  {t('common.cancel')}
                </button>
              </div>
            </div>
          ) : (
            <div class="kvm-atx-actions">
              <button type="button" disabled={powerDisabled} onClick={() => { onRunAction(KVM_ATX_ACTION.POWER); }}>
                {t('kvm.atx_action_power')}
              </button>
              <button type="button" class="is-danger" disabled={powerDisabled} onClick={() => setAtxConfirmAction(KVM_ATX_ACTION.POWER_LONG)}>
                {t('kvm.atx_action_power_long')}
              </button>
              <button type="button" class="is-danger" disabled={resetDisabled} onClick={() => setAtxConfirmAction(KVM_ATX_ACTION.RESET)}>
                {t('kvm.atx_action_reset')}
              </button>
              <button type="button" disabled={atxBusy} onClick={onRefresh}>
                {t('common.refresh')}
              </button>
            </div>
          )}
        </>
      )}
    </div>
  ), document.fullscreenElement ?? document.body);
}

export interface KvmMsdDrawerProps {
  open: boolean;
  isSurfaceVisible: boolean;
  inputActive: boolean;
  mobileDevice: boolean;
  displayName: string;
  msdAllowedByDevice: boolean;
  surfaceOperable: boolean;
  msdState: ParsedMsdState | null;
  msdBusy: boolean;
  msdError: string | null;
  msdErrorCode: string | null;
  msdUrlInput: string;
  setMsdUrlInput: (val: string) => void;
  msdImageNameInput: string;
  setMsdImageNameInput: (val: string) => void;
  setMsdError: (err: string | null) => void;
  localUpload?: KvmMsdLocalUploadState;
  onUploadLocalFile?: (file: File) => void;
  onCancelLocalUpload?: () => void;
  onRefresh: () => void;
  onClose: () => void;
  onRunAction: (params: KvmMsdActionParams) => void;
}

function formatMsdUploadTransportLabel(
  mode: FileUploadTransportMode | null,
  t: (key: string) => string,
): string {
  switch (mode) {
    case FILE_UPLOAD_TRANSPORT_MODE.DIRECT:
      return t('kvm.msd_local_upload_mode_direct');
    case FILE_UPLOAD_TRANSPORT_MODE.RELAY:
    case FILE_UPLOAD_TRANSPORT_MODE.FALLING_BACK:
      return t('kvm.msd_local_upload_mode_relay');
    default:
      return t('kvm.msd_local_upload_mode_connecting');
  }
}

export function KvmMsdDrawer({
  open,
  isSurfaceVisible,
  inputActive,
  mobileDevice,
  displayName,
  msdAllowedByDevice,
  surfaceOperable,
  msdState,
  msdBusy,
  msdError,
  msdErrorCode,
  msdUrlInput,
  setMsdUrlInput,
  msdImageNameInput,
  setMsdImageNameInput,
  setMsdError,
  localUpload,
  onUploadLocalFile,
  onCancelLocalUpload,
  onRefresh,
  onClose,
  onRunAction,
}: KvmMsdDrawerProps) {
  const { t } = useTranslation();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [dragOver, setDragOver] = useState(false);
  if (!open || !isSurfaceVisible || !inputActive) return null;
  const uploading = Boolean(localUpload?.uploading);
  const canUploadLocal = Boolean(surfaceOperable && msdState?.storagePath && !uploading && onUploadLocalFile);
  return (
    <aside
      class={`remote-desktop-file-drawer kvm-msd-drawer ${mobileDevice ? 'is-mobile ' : ''}${REMOTE_DESKTOP_OVERLAY_CLASS}`}
      aria-label={t('kvm.msd_title')}
    >
      <div class="remote-desktop-file-drawer-head">
        <div class="remote-desktop-file-drawer-copy">
          <strong>{t('kvm.msd_title')}</strong>
          <span>{displayName}</span>
        </div>
        <div class="remote-desktop-file-drawer-actions">
          <button
            type="button"
            class="remote-desktop-file-control"
            disabled={msdBusy || !msdAllowedByDevice || !surfaceOperable}
            onClick={onRefresh}
          >{t('common.refresh')}</button>
          <button
            type="button"
            class="remote-desktop-file-control is-close"
            onClick={onClose}
          >{t('common.close')}</button>
        </div>
      </div>

      <div class="kvm-msd-body">
        {(!msdAllowedByDevice || msdErrorCode === KVM_ERROR.MSD_UNAVAILABLE_NON_OTG || msdState?.enabled === false) ? (
          <div class="kvm-msd-non-otg" role="status">
            <strong>{t('kvm.msd_unavailable_title')}</strong>
            <p>{t('kvm.msd_non_otg_hint')}</p>
          </div>
        ) : (
          <>
            {msdError && <p class="kvm-error-note" role="alert">{msdError}</p>}

            <div class="kvm-msd-status-card">
              <div>
                <strong>{t('kvm.msd_drive_status')}</strong>
                <span>
                  {msdState?.connected
                    ? t('kvm.msd_mounted_detail', {
                        image: msdState.activeImage ?? t('kvm.msd_unknown_image'),
                        mode: t(`kvm.msd_mode_${msdState.mode}`),
                      })
                    : t('kvm.msd_unmounted')}
                </span>
              </div>
              {msdState?.connected && (
                <button
                  type="button"
                  class="is-danger"
                  disabled={msdBusy || !surfaceOperable}
                  onClick={() => { onRunAction({ action: KVM_MSD_ACTION.UNMOUNT }); }}
                >{t('kvm.msd_unmount')}</button>
              )}
            </div>

            {onUploadLocalFile && (
              <div
                class={`kvm-msd-local-upload${dragOver ? ' is-drag-over' : ''}`}
                data-testid="kvm-msd-local-upload"
                onDragEnter={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (canUploadLocal) setDragOver(true);
                }}
                onDragOver={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  if (canUploadLocal) setDragOver(true);
                }}
                onDragLeave={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  const nextTarget = e.relatedTarget as Node | null;
                  if (!nextTarget || !e.currentTarget.contains(nextTarget)) {
                    setDragOver(false);
                  }
                }}
                onDrop={(e) => {
                  e.preventDefault();
                  e.stopPropagation();
                  setDragOver(false);
                  if (!canUploadLocal) return;
                  const droppedFile = e.dataTransfer?.files?.[0];
                  if (droppedFile) onUploadLocalFile(droppedFile);
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={KVM_MSD_IMAGE_ACCEPT}
                  data-testid="kvm-msd-file-input"
                  style={{ display: 'none' }}
                  disabled={!canUploadLocal}
                  onChange={(e) => {
                    const input = e.currentTarget as HTMLInputElement;
                    const pickedFile = input.files?.[0];
                    input.value = '';
                    if (pickedFile && canUploadLocal) {
                      onUploadLocalFile(pickedFile);
                    }
                  }}
                />
                <div class="kvm-msd-local-upload-head">
                  <div class="kvm-msd-local-upload-copy">
                    <strong>{t('kvm.msd_local_upload_label')}</strong>
                    <span>
                      {msdState?.storagePath
                        ? t('kvm.msd_local_upload_hint')
                        : t('kvm.msd_local_upload_unavailable')}
                    </span>
                  </div>
                  <button
                    type="button"
                    class="kvm-msd-local-upload-btn"
                    disabled={!canUploadLocal}
                    onClick={() => { fileInputRef.current?.click(); }}
                  >{t('kvm.msd_local_upload_button')}</button>
                </div>
                {uploading && localUpload && (
                  <div class="kvm-msd-upload-status" data-testid="kvm-msd-upload-status">
                    <div class="kvm-msd-upload-meta">
                      <span class="kvm-msd-upload-name">{localUpload.fileName ?? ''}</span>
                      <span class="kvm-msd-upload-size">{formatByteSize(localUpload.sizeBytes)}</span>
                      <span class="kvm-msd-upload-badge">
                        {formatMsdUploadTransportLabel(localUpload.transport, t)}
                      </span>
                      <span class="kvm-msd-upload-pct">{localUpload.progress}%</span>
                      <button
                        type="button"
                        class="is-danger kvm-msd-upload-cancel"
                        onClick={() => { onCancelLocalUpload?.(); }}
                      >{t('common.cancel')}</button>
                    </div>
                    <div
                      class="kvm-msd-upload-progress"
                      role="progressbar"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={localUpload.progress}
                    >
                      <div
                        class="kvm-msd-upload-progress-fill"
                        style={{ width: `${localUpload.progress}%` }}
                      />
                    </div>
                  </div>
                )}
              </div>
            )}

            <form
              class="kvm-msd-url-form"
              onSubmit={(e) => {
                e.preventDefault();
                const url = msdUrlInput.trim();
                if (!isValidKvmMsdImageUrl(url)) {
                  setMsdError(t('kvm.msd_invalid_url'));
                  return;
                }
                onRunAction({
                  action: KVM_MSD_ACTION.UPLOAD_URL,
                  url,
                  ...(msdImageNameInput.trim() ? { image: msdImageNameInput.trim() } : {}),
                });
              }}
            >
              <label>
                <span>{t('kvm.msd_remote_url_label')}</span>
                <input
                  type="url"
                  value={msdUrlInput}
                  placeholder={t('kvm.msd_remote_url_placeholder')}
                  onInput={(e) => setMsdUrlInput((e.currentTarget as HTMLInputElement).value)}
                />
              </label>
              <div class="kvm-msd-url-row">
                <input
                  type="text"
                  value={msdImageNameInput}
                  placeholder={t('kvm.msd_image_name_placeholder')}
                  onInput={(e) => setMsdImageNameInput((e.currentTarget as HTMLInputElement).value)}
                />
                <button type="submit" disabled={msdBusy || !surfaceOperable || !msdUrlInput.trim()}>
                  {t('kvm.msd_pull_url')}
                </button>
              </div>
            </form>

            <div class="kvm-msd-list">
              <div class="kvm-msd-list-head">
                <strong>{t('kvm.msd_images_title')}</strong>
                {typeof msdState?.storageFreeBytes === 'number' && (
                  <span>{t('kvm.msd_storage_free', { free: formatByteSize(msdState.storageFreeBytes) })}</span>
                )}
              </div>
              {(!msdState || msdState.images.length === 0) ? (
                <p class="remote-desktop-file-empty">{t('kvm.msd_no_images')}</p>
              ) : (
                <ul class="kvm-msd-image-items">
                  {msdState.images.map((img) => {
                    const isMounted = msdState.connected && msdState.activeImage === img.name;
                    return (
                      <li key={img.name} class={`kvm-msd-image-item${isMounted ? ' is-mounted' : ''}`}>
                        <div class="kvm-msd-image-meta">
                          <strong>{img.name}</strong>
                          {typeof img.sizeBytes === 'number' && <span>{formatByteSize(img.sizeBytes)}</span>}
                        </div>
                        <div class="kvm-msd-image-actions">
                          <button
                            type="button"
                            disabled={msdBusy || !surfaceOperable}
                            onClick={() => {
                              onRunAction({
                                action: KVM_MSD_ACTION.MOUNT,
                                image: img.name,
                                mode: KVM_MSD_DRIVE_MODE.CDROM,
                              });
                            }}
                          >{t('kvm.msd_mount_cdrom')}</button>
                          <button
                            type="button"
                            disabled={msdBusy || !surfaceOperable}
                            onClick={() => {
                              onRunAction({
                                action: KVM_MSD_ACTION.MOUNT,
                                image: img.name,
                                mode: KVM_MSD_DRIVE_MODE.FLASH,
                              });
                            }}
                          >{t('kvm.msd_mount_flash')}</button>
                          <button
                            type="button"
                            class="is-danger"
                            disabled={msdBusy || !surfaceOperable || isMounted}
                            onClick={() => {
                              onRunAction({
                                action: KVM_MSD_ACTION.REMOVE,
                                image: img.name,
                              });
                            }}
                          >{t('kvm.msd_remove')}</button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
