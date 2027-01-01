export const ONLYOFFICE_SERVICE_ENV = {
  ENABLED: 'ONLYOFFICE_ENABLED',
  JWT_SECRET: 'ONLYOFFICE_JWT_SECRET',
  PUBLIC_URL: 'ONLYOFFICE_PUBLIC_URL',
  INTERNAL_URL: 'ONLYOFFICE_INTERNAL_URL',
} as const;

export const ONLYOFFICE_SERVICE_DEFAULTS = {
  IMAGE: 'onlyoffice/documentserver:latest',
  INTERNAL_URL: 'http://onlyoffice:80',
  SUBPATH: '/onlyoffice',
  JWT_SECRET_BYTES: 32,
} as const;

export const ONLYOFFICE_VOLUME_NAMES = {
  DATA: 'onlyoffice_data',
  LOGS: 'onlyoffice_logs',
} as const;

export function defaultOnlyOfficePublicUrl(domain: string): string {
  const normalized = domain
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  return `https://${normalized}${ONLYOFFICE_SERVICE_DEFAULTS.SUBPATH}`;
}

export function isOnlyOfficeEnabledValue(value: string | boolean | undefined | null): boolean {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return true;
  const normalized = value.trim().toLowerCase();
  if (!normalized) return true;
  return normalized !== 'false' && normalized !== '0' && normalized !== 'no' && normalized !== 'off';
}

export const ONLYOFFICE_MOBILE_FIT_WIDTH_ZOOM = -2 as const;

export interface OnlyOfficeEditorPresentation {
  type?: 'desktop' | 'mobile' | 'embedded';
  customization: {
    forcesave: boolean;
    compactHeader: boolean;
    compactToolbar?: boolean;
    toolbarNoTabs?: boolean;
    toolbarHideFileName?: boolean;
    hideRightMenu?: boolean;
    hideRulers?: boolean;
    zoom?: number;
    layout?: {
      leftMenu?: boolean;
      rightMenu?: boolean;
    };
    help?: boolean;
    feedback?: boolean;
    chat?: boolean;
  };
}

export function parseOnlyOfficeMobileParam(value: string | boolean | undefined | null): boolean {
  if (typeof value === 'boolean') return value;
  if (value === undefined || value === null) return false;
  const normalized = value.trim().toLowerCase();
  return normalized === '1' || normalized === 'true';
}

/**
 * Resolve the effective ONLYOFFICE/Collabora mode with mobile view-first default.
 * Non-editable targets always resolve to 'view'. Mobile requests default to 'view'
 * unless 'edit' is explicitly requested; desktop requests keep legacy 'edit' default.
 */
export function resolveOnlyOfficeEffectiveMode(options: {
  canEdit: boolean;
  requestedMode?: string | null;
  isMobile: boolean;
}): 'view' | 'edit' {
  if (!options.canEdit) return 'view';
  if (options.isMobile) {
    return options.requestedMode === 'edit' ? 'edit' : 'view';
  }
  return options.requestedMode === 'view' ? 'view' : 'edit';
}

function normalizeOnlyOfficeTypeToken(value: unknown): string {
  return typeof value === 'string' ? value.trim().toLowerCase() : '';
}

export function isOnlyOfficePdfDocument(info: {
  fileType?: unknown;
  documentType?: unknown;
}): boolean {
  return (
    normalizeOnlyOfficeTypeToken(info.fileType) === 'pdf'
    || normalizeOnlyOfficeTypeToken(info.documentType) === 'pdf'
  );
}

const ONLYOFFICE_SPREADSHEET_FILE_TYPES = new Set([
  'xlsx',
  'xls',
  'xlsm',
  'xlsb',
  'xltx',
  'xltm',
  'ods',
  'fods',
  'ots',
  'csv',
]);

export function isOnlyOfficeSpreadsheetDocument(info: {
  fileType?: unknown;
  documentType?: unknown;
}): boolean {
  return (
    normalizeOnlyOfficeTypeToken(info.documentType) === 'cell'
    || ONLYOFFICE_SPREADSHEET_FILE_TYPES.has(normalizeOnlyOfficeTypeToken(info.fileType))
  );
}

export function buildOnlyOfficeEditorPresentation(options: {
  mode: 'view' | 'edit';
  mobile: boolean;
  fileType?: string;
  documentType?: string;
}): OnlyOfficeEditorPresentation {
  if (!options.mobile) {
    return {
      customization: {
        forcesave: true,
        compactHeader: true,
      },
    };
  }
  const isPdf = isOnlyOfficePdfDocument({
    fileType: options.fileType,
    documentType: options.documentType,
  });
  const isSpreadsheet = isOnlyOfficeSpreadsheetDocument({
    fileType: options.fileType,
    documentType: options.documentType,
  });
  return {
    type: options.mode === 'view' ? 'embedded' : 'desktop',
    customization: {
      forcesave: true,
      compactHeader: true,
      compactToolbar: true,
      ...(isPdf ? {} : { toolbarNoTabs: true }),
      ...(isSpreadsheet ? {} : { zoom: ONLYOFFICE_MOBILE_FIT_WIDTH_ZOOM }),
      hideRightMenu: true,
      hideRulers: true,
      layout: {
        leftMenu: false,
        rightMenu: false,
      },
      help: false,
      feedback: false,
      chat: false,
      toolbarHideFileName: true,
    },
  };
}

/**
 * Shallow-copy sanitizer for DocsAPI.DocEditor configs returned by servers.
 * Removes `editorConfig.customization.toolbarNoTabs` for PDF documents so
 * ONLYOFFICE CE 10.0.0 does not append `&indexPostfix=_loader` and redirect to
 * the missing `pdfeditor/main/index_loader.html` (404), including when talking
 * to older servers that still emit `toolbarNoTabs: true`.
 * Never mutates the input object and preserves `token` and all other fields.
 */
export function normalizeOnlyOfficeClientEditorConfig(
  rawConfig: Record<string, unknown>,
  fallback?: { fileType?: unknown; documentType?: unknown },
): Record<string, unknown> {
  const doc =
    rawConfig.document && typeof rawConfig.document === 'object'
      ? (rawConfig.document as Record<string, unknown>)
      : null;
  const isPdf = isOnlyOfficePdfDocument({
    fileType: doc?.fileType ?? fallback?.fileType,
    documentType: rawConfig.documentType ?? fallback?.documentType,
  });
  if (!isPdf) return rawConfig;

  const editorConfig =
    rawConfig.editorConfig && typeof rawConfig.editorConfig === 'object'
      ? (rawConfig.editorConfig as Record<string, unknown>)
      : null;
  const customization =
    editorConfig?.customization && typeof editorConfig.customization === 'object'
      ? (editorConfig.customization as Record<string, unknown>)
      : null;
  if (!editorConfig || !customization || !Object.prototype.hasOwnProperty.call(customization, 'toolbarNoTabs')) {
    return rawConfig;
  }

  const { toolbarNoTabs: _omitted, ...nextCustomization } = customization;
  return {
    ...rawConfig,
    editorConfig: {
      ...editorConfig,
      customization: nextCustomization,
    },
  };
}
