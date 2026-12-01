import { z } from 'zod';
import {
  CLOUD_DOC_INSPECT_QUERY_FIELDS,
  CLOUD_DOC_OPS_BANNED_ELEMENTS,
  CLOUD_DOC_OPS_BANNED_PROPS,
  CLOUD_DOC_OPS_MAX_BATCH_SIZE,
  parseDomPath,
  resolveTargetElementKind,
  type CloudDocOpItem,
  type CloudDocOoxmlFormat,
} from '../../../shared/cloud-docs.js';

export const SafeTextSchema = z.string().max(65536).refine((s) => !s.includes('\0'), {
  message: 'Text must not contain NUL bytes',
});

export const SafeShortSchema = z.string().min(1).max(256).refine((s) => !s.includes('\0'), {
  message: 'String must be 1..256 chars with no NUL bytes',
});

export const BoolFlagSchema = z.union([z.boolean(), z.enum(['true', 'false'])]);
export const HexColorSchema = z.string().regex(/^#[0-9A-Fa-f]{6}$/);
export const CssDimSchema = z.string().regex(/^-?\d+(?:\.\d+)?(?:pt|px|cm|mm|in|emu|%)?$/);

export const SafeWebUriSchema = z.string().min(1).max(2048).refine((u) => {
  if (u.startsWith('#')) return !/[\s\0]/.test(u);
  try {
    const p = new URL(u);
    return ['https:', 'http:', 'mailto:'].includes(p.protocol);
  } catch {
    return false;
  }
}, { message: 'URL must be a safe http/https/mailto URL or bookmark fragment' });

export const PHASE1_PROPS_BY_FORMAT = {
  docx: {
    paragraph: z.object({
      text: SafeTextSchema,
      style: SafeShortSchema,
      align: z.enum(['left', 'center', 'right', 'both', 'justify']),
      spaceBefore: CssDimSchema,
      spaceAfter: CssDimSchema,
      lineRule: SafeShortSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      underline: SafeShortSchema,
      strike: BoolFlagSchema,
      font: SafeShortSchema,
      size: CssDimSchema,
      color: HexColorSchema,
      highlight: SafeShortSchema,
      listStyle: SafeShortSchema,
      numId: z.coerce.number().int().min(0),
      numLevel: z.coerce.number().int().min(0).max(8),
      'revision.author': SafeShortSchema,
    }).strict().partial(),
    run: z.object({
      text: SafeTextSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      underline: SafeShortSchema,
      strike: BoolFlagSchema,
      font: SafeShortSchema,
      'font.latin': SafeShortSchema,
      'font.ea': SafeShortSchema,
      size: CssDimSchema,
      color: HexColorSchema,
      highlight: SafeShortSchema,
      'revision.type': z.enum(['ins', 'del']),
      'revision.author': SafeShortSchema,
    }).strict().partial(),
    table: z.object({
      rows: z.coerce.number().int().min(1).max(100),
      cols: z.coerce.number().int().min(1).max(32),
      style: SafeShortSchema,
      width: CssDimSchema,
      align: z.enum(['left', 'center', 'right']),
      'border.all': SafeShortSchema,
      colWidths: SafeShortSchema,
    }).strict().partial(),
    'table-row': z.object({
      height: CssDimSchema,
      header: BoolFlagSchema,
      cantSplit: BoolFlagSchema,
    }).strict().partial(),
    'table-cell': z.object({
      text: SafeTextSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      font: SafeShortSchema,
      size: CssDimSchema,
      color: HexColorSchema,
      fill: HexColorSchema,
      width: CssDimSchema,
      colspan: z.coerce.number().int().min(1).max(32),
      align: z.enum(['left', 'center', 'right']),
      valign: z.enum(['top', 'center', 'bottom']),
    }).strict().partial(),
    comment: z.object({
      text: SafeTextSchema,
      author: SafeShortSchema,
      initials: SafeShortSchema,
      runStart: z.coerce.number().int().min(0),
    }).strict().partial(),
    header: z.object({
      type: z.enum(['default', 'first', 'even']),
      text: SafeTextSchema,
      align: z.enum(['left', 'center', 'right']),
      font: SafeShortSchema,
      size: CssDimSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      color: HexColorSchema,
    }).strict().partial(),
    footer: z.object({
      type: z.enum(['default', 'first', 'even']),
      text: SafeTextSchema,
      align: z.enum(['left', 'center', 'right']),
      font: SafeShortSchema,
      size: CssDimSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      color: HexColorSchema,
    }).strict().partial(),
    hyperlink: z.object({
      text: SafeShortSchema,
      url: SafeWebUriSchema,
      anchor: SafeShortSchema,
      tooltip: SafeShortSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      underline: SafeShortSchema,
      color: HexColorSchema,
      font: SafeShortSchema,
      size: CssDimSchema,
    }).strict().partial(),
    bookmark: z.object({
      name: SafeShortSchema,
      text: SafeTextSchema,
    }).strict().partial(),
    pagebreak: z.object({
      type: z.enum(['page', 'column', 'textWrapping']),
    }).strict().partial(),
    chart: z.object({
      chartType: SafeShortSchema,
      categories: SafeTextSchema,
      width: CssDimSchema,
      height: CssDimSchema,
    }).strict().partial(),
    shape: z.object({
      geometry: SafeShortSchema,
      width: CssDimSchema,
      height: CssDimSchema,
      fill: HexColorSchema,
      'line.color': HexColorSchema,
      'line.width': CssDimSchema,
      alt: SafeShortSchema,
    }).strict().partial(),
    textbox: z.object({
      text: SafeTextSchema,
      width: CssDimSchema,
      height: CssDimSchema,
      fill: HexColorSchema,
      'line.color': HexColorSchema,
    }).strict().partial(),
  },
  xlsx: {
    sheet: z.object({
      name: z.string().min(1).max(31).regex(/^[^*?:/\\[\]]+$/),
    }).strict().partial(),
    row: z.object({
      height: z.coerce.number().min(1).max(409),
      hidden: BoolFlagSchema,
    }).strict().partial(),
    cell: z.object({
      value: z.union([SafeTextSchema, z.number().finite(), z.boolean()]),
      formula: z.string().max(8192).refine((s) => s.startsWith('=') && !s.includes('\0')),
      numberformat: SafeShortSchema,
      numFmtId: z.coerce.number().int().min(0).max(999),
      'font.bold': BoolFlagSchema,
      'font.italic': BoolFlagSchema,
      'font.name': SafeShortSchema,
      'font.size': z.coerce.number().min(1).max(409),
      'font.color': HexColorSchema,
      fill: HexColorSchema,
      strike: BoolFlagSchema,
      underline: SafeShortSchema,
      'alignment.horizontal': z.enum(['left', 'center', 'right', 'justify']),
      'alignment.vertical': z.enum(['top', 'center', 'bottom']),
      'alignment.wrapText': BoolFlagSchema,
      link: SafeWebUriSchema,
      tooltip: SafeShortSchema,
    }).strict().partial(),
    comment: z.object({
      text: SafeTextSchema,
      author: SafeShortSchema,
      ref: SafeShortSchema,
    }).strict().partial(),
    chart: z.object({
      chartType: SafeShortSchema,
      x: CssDimSchema,
      y: CssDimSchema,
      width: CssDimSchema,
      height: CssDimSchema,
    }).strict().partial(),
    table: z.object({
      ref: SafeShortSchema,
      displayName: SafeShortSchema,
      style: SafeShortSchema,
      headerRow: BoolFlagSchema,
    }).strict().partial(),
  },
  pptx: {
    slide: z.object({
      layout: SafeShortSchema,
      title: SafeShortSchema,
      background: HexColorSchema,
      notes: SafeTextSchema,
      hidden: BoolFlagSchema,
      name: SafeShortSchema,
    }).strict().partial(),
    shape: z.object({
      text: SafeTextSchema,
      geometry: SafeShortSchema,
      x: CssDimSchema,
      y: CssDimSchema,
      width: CssDimSchema,
      height: CssDimSchema,
      fill: HexColorSchema,
      color: HexColorSchema,
      size: CssDimSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      'font.latin': SafeShortSchema,
      'font.ea': SafeShortSchema,
    }).strict().partial(),
    textbox: z.object({
      text: SafeTextSchema,
      x: CssDimSchema,
      y: CssDimSchema,
      width: CssDimSchema,
      height: CssDimSchema,
      fill: HexColorSchema,
      color: HexColorSchema,
      size: CssDimSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      font: SafeShortSchema,
      align: z.enum(['left', 'center', 'right', 'justify']),
    }).strict().partial(),
    notes: z.object({
      text: SafeTextSchema,
    }).strict().partial(),
    paragraph: z.object({
      text: SafeTextSchema,
      align: z.enum(['left', 'center', 'right', 'justify']),
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      color: HexColorSchema,
      size: CssDimSchema,
    }).strict().partial(),
    run: z.object({
      text: SafeTextSchema,
      font: SafeShortSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      underline: BoolFlagSchema,
      color: HexColorSchema,
      size: CssDimSchema,
    }).strict().partial(),
    table: z.object({
      cols: z.coerce.number().int().min(1).max(32),
      x: CssDimSchema,
      y: CssDimSchema,
      height: CssDimSchema,
      colWidths: SafeShortSchema,
    }).strict().partial(),
    'table-row': z.object({
      height: CssDimSchema,
    }).strict().partial(),
    'table-cell': z.object({
      text: SafeTextSchema,
      bold: BoolFlagSchema,
      italic: BoolFlagSchema,
      font: SafeShortSchema,
      size: CssDimSchema,
      color: HexColorSchema,
      align: z.enum(['left', 'center', 'right']),
      valign: z.enum(['top', 'center', 'bottom']),
    }).strict().partial(),
    comment: z.object({
      text: SafeTextSchema,
      author: SafeShortSchema,
      initials: SafeShortSchema,
      x: CssDimSchema,
      y: CssDimSchema,
    }).strict().partial(),
    hyperlink: z.object({
      link: SafeWebUriSchema,
      tooltip: SafeShortSchema,
    }).strict().partial(),
    chart: z.object({
      chartType: SafeShortSchema,
      x: CssDimSchema,
      y: CssDimSchema,
      name: SafeShortSchema,
    }).strict().partial(),
  },
} as const;

function hasAnyDefinedProp(props: Record<string, unknown> | undefined): boolean {
  if (!props) return false;
  return Object.entries(props).some(([, v]) => v !== undefined);
}

function rejectBannedProps(
  props: Record<string, unknown> | undefined,
  ctx: z.RefinementCtx,
  pathPrefix: Array<string | number>,
): boolean {
  if (!props) return true;
  for (const key of Object.keys(props)) {
    if (CLOUD_DOC_OPS_BANNED_PROPS.has(key) || CLOUD_DOC_OPS_BANNED_PROPS.has(key.toLowerCase())) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [...pathPrefix, key],
        message: `Property "${key}" is banned`,
      });
      return false;
    }
  }
  return true;
}

const InspectFindSchema = z.string().min(1).max(120)
  .refine((s) => !s.includes('\0'), {
    message: 'String must be 1..120 chars with no NUL bytes',
  })
  .refine((v) => !/^r["']/i.test(v), {
    message: 'Regex patterns are not allowed in query find; pass a literal substring',
  });

export function buildInspectRequestSchema(format: CloudDocOoxmlFormat) {
  return z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('summary') }).strict(),
    z.object({
      mode: z.literal('get'),
      path: z.string().max(240).optional(),
      depth: z.number().int().min(1).max(4).optional(),
    }).strict().superRefine((val, ctx) => {
      if (val.path !== undefined) {
        const res = parseDomPath(val.path, format, 'read');
        if (!res.ok) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['path'], message: res.reason });
        }
      }
    }),
    z.object({
      mode: z.literal('query'),
      selector: z.string().min(1).max(200).refine((s) => !s.includes('\0')),
      find: InspectFindSchema.optional(),
      compact: z.boolean().optional(),
      fields: z.array(z.enum(CLOUD_DOC_INSPECT_QUERY_FIELDS)).max(8).optional(),
    }).strict(),
    z.object({
      mode: z.literal('view_text'),
      range: z.string().regex(/^[A-Za-z0-9_!:$]{1,64}$/).optional(),
    }).strict(),
    z.object({ mode: z.literal('validate') }).strict(),
  ]);
}

function validatePathWithKind(
  raw: string,
  format: CloudDocOoxmlFormat,
  kind: 'parent' | 'target',
  ctx: z.RefinementCtx,
  field: string,
): boolean {
  const res = parseDomPath(raw, format, kind);
  if (!res.ok) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: res.reason });
    return false;
  }
  return true;
}

export function buildCloudDocOpSchema(format: CloudDocOoxmlFormat) {
  const formatPropsMap = PHASE1_PROPS_BY_FORMAT[format] as Record<string, z.ZodTypeAny>;
  const allowedElements = Object.keys(formatPropsMap) as [string, ...string[]];

  const addSchema = z.object({
    command: z.literal('add'),
    parent: z.string(),
    type: z.enum(allowedElements),
    props: z.record(z.string(), z.unknown()),
    index: z.number().int().min(0).optional(),
    before: z.string().optional(),
    after: z.string().optional(),
  }).strict().superRefine((op, ctx) => {
    validatePathWithKind(op.parent, format, 'parent', ctx, 'parent');
    if (CLOUD_DOC_OPS_BANNED_ELEMENTS.has(op.type.toLowerCase())) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['type'], message: `Element "${op.type}" is banned` });
      return;
    }
    const posFlags = [op.index !== undefined, op.before !== undefined, op.after !== undefined].filter(Boolean).length;
    if (posFlags > 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['index'], message: 'index, before, and after are mutually exclusive' });
    }
    if (op.before !== undefined) validatePathWithKind(op.before, format, 'target', ctx, 'before');
    if (op.after !== undefined) validatePathWithKind(op.after, format, 'target', ctx, 'after');

    if (!rejectBannedProps(op.props, ctx, ['props'])) return;
    const propSchema = formatPropsMap[op.type];
    if (!propSchema) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['type'], message: `Unsupported element type "${op.type}" for ${format}` });
      return;
    }
    const parsedProps = propSchema.safeParse(op.props);
    if (!parsedProps.success) {
      for (const issue of parsedProps.error.issues) {
        ctx.addIssue({
          ...issue,
          path: ['props', ...issue.path],
        });
      }
    }
  });

  const setSchema = z.object({
    command: z.literal('set'),
    path: z.string(),
    targetType: z.enum(allowedElements).optional(),
    find: SafeShortSchema.optional(),
    replace: SafeTextSchema.optional(),
    props: z.record(z.string(), z.unknown()).optional(),
  }).strict().superRefine((op, ctx) => {
    if (!validatePathWithKind(op.path, format, 'target', ctx, 'path')) return;
    const resolvedKind = resolveTargetElementKind(format, op.path);
    if (!resolvedKind || !formatPropsMap[resolvedKind]) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path'],
        message: `Target path does not resolve to an editable element kind for ${format}`,
      });
      return;
    }
    if (op.targetType !== undefined) {
      if (CLOUD_DOC_OPS_BANNED_ELEMENTS.has(op.targetType.toLowerCase())) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['targetType'], message: `Element "${op.targetType}" is banned` });
        return;
      }
      const compatible =
        op.targetType === resolvedKind
        || (format === 'pptx' && resolvedKind === 'shape' && op.targetType === 'textbox');
      if (!compatible) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['targetType'],
          message: `targetType "${op.targetType}" conflicts with resolved kind "${resolvedKind}"`,
        });
      }
    }
    if (op.find !== undefined) {
      if (/^r["']/i.test(op.find)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['find'],
          message: 'Regex prefix r"..." is forbidden in find; literal substring only',
        });
      }
      if (op.replace === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['replace'],
          message: 'replace is required when find is supplied',
        });
      }
    } else if (op.replace !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['find'],
        message: 'find is required when replace is supplied',
      });
    }

    const hasProps = hasAnyDefinedProp(op.props);
    const hasFindReplace = op.find !== undefined && op.replace !== undefined;
    if (!hasProps && !hasFindReplace) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['props'],
        message: 'set requires non-empty props or both find and replace',
      });
      return;
    }

    if (op.props !== undefined) {
      if (!rejectBannedProps(op.props, ctx, ['props'])) return;
      const schemaKey =
        format === 'pptx' && resolvedKind === 'shape' && op.targetType === 'textbox'
          ? 'textbox'
          : resolvedKind;
      const propSchema = formatPropsMap[schemaKey];
      if (!propSchema) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['path'], message: `Unsupported element "${schemaKey}"` });
        return;
      }
      const parsedProps = propSchema.safeParse(op.props);
      if (!parsedProps.success) {
        for (const issue of parsedProps.error.issues) {
          ctx.addIssue({
            ...issue,
            path: ['props', ...issue.path],
          });
        }
      }
    }
  });

  const removeSchema = z.object({
    command: z.literal('remove'),
    path: z.string(),
    shift: z.enum(['left', 'up']).optional(),
    trackChangeAuthor: SafeShortSchema.optional(),
  }).strict().superRefine((op, ctx) => {
    if (!validatePathWithKind(op.path, format, 'target', ctx, 'path')) return;
    const resolvedKind = resolveTargetElementKind(format, op.path);
    if (op.shift !== undefined && !(format === 'xlsx' && resolvedKind === 'cell')) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['shift'],
        message: 'shift is permitted only on xlsx cell paths',
      });
    }
    if (
      op.trackChangeAuthor !== undefined
      && !(format === 'docx' && (resolvedKind === 'paragraph' || resolvedKind === 'run'))
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['trackChangeAuthor'],
        message: 'trackChangeAuthor is permitted only on docx paragraph or run paths',
      });
    }
  });

  const moveSchema = z.object({
    command: z.literal('move'),
    path: z.string(),
    to: z.string().optional(),
    index: z.number().int().min(0).optional(),
    before: z.string().optional(),
    after: z.string().optional(),
    trackChangeAuthor: SafeShortSchema.optional(),
  }).strict().superRefine((op, ctx) => {
    validatePathWithKind(op.path, format, 'target', ctx, 'path');
    if (op.to === undefined && op.index === undefined && op.before === undefined && op.after === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['to'],
        message: 'move requires at least one of to, index, before, or after',
      });
    }
    const posFlags = [op.index !== undefined, op.before !== undefined, op.after !== undefined].filter(Boolean).length;
    if (posFlags > 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['index'],
        message: 'index, before, and after are mutually exclusive',
      });
    }
    if (op.to !== undefined) validatePathWithKind(op.to, format, 'target', ctx, 'to');
    if (op.before !== undefined) validatePathWithKind(op.before, format, 'target', ctx, 'before');
    if (op.after !== undefined) validatePathWithKind(op.after, format, 'target', ctx, 'after');
    if (op.trackChangeAuthor !== undefined && format !== 'docx') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['trackChangeAuthor'],
        message: 'trackChangeAuthor on move is supported for docx only',
      });
    }
  });

  const swapSchema = z.object({
    command: z.literal('swap'),
    path1: z.string(),
    path2: z.string(),
  }).strict().superRefine((op, ctx) => {
    validatePathWithKind(op.path1, format, 'target', ctx, 'path1');
    validatePathWithKind(op.path2, format, 'target', ctx, 'path2');
    if (op.path1 === op.path2) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['path2'],
        message: 'path1 and path2 must be distinct',
      });
    }
  });

  return z.discriminatedUnion('command', [
    addSchema,
    setSchema,
    removeSchema,
    moveSchema,
    swapSchema,
  ]);
}

export function buildCloudDocOpsEnvelopeSchema(format: CloudDocOoxmlFormat) {
  const opSchema = buildCloudDocOpSchema(format);
  return z.object({
    expectedVersion: z.number().int().min(1).optional(),
    mediation: z.enum(['safe', 'live_or_save']).optional().default('safe'),
    idempotencyKey: z.string().regex(/^[A-Za-z0-9_.:-]{8,64}$/).optional(),
    summary: z.string().max(120).optional(),
    validateAfter: z.literal(true).optional().default(true),
    ops: z.array(opSchema).min(1).max(CLOUD_DOC_OPS_MAX_BATCH_SIZE),
  }).strict();
}

export function serializeOpsForOfficeCliBatch(ops: readonly CloudDocOpItem[]): Array<Record<string, unknown>> {
  return ops.map((op) => {
    switch (op.command) {
      case 'add':
        return {
          command: 'add',
          parent: op.parent,
          type: op.type,
          props: op.props,
          ...(op.index !== undefined ? { index: op.index } : {}),
          ...(op.before !== undefined ? { before: op.before } : {}),
          ...(op.after !== undefined ? { after: op.after } : {}),
        };
      case 'set': {
        const mergedProps: Record<string, unknown> = { ...(op.props ?? {}) };
        if (op.find !== undefined && op.replace !== undefined) {
          mergedProps.find = op.find;
          mergedProps.replace = op.replace;
        }
        return {
          command: 'set',
          path: op.path,
          props: mergedProps,
        };
      }
      case 'remove': {
        const props: Record<string, unknown> = {};
        if (op.shift !== undefined) props.shift = op.shift;
        if (op.trackChangeAuthor !== undefined) props['trackChange.author'] = op.trackChangeAuthor;
        return {
          command: 'remove',
          path: op.path,
          ...(Object.keys(props).length > 0 ? { props } : {}),
        };
      }
      case 'move':
        return {
          command: 'move',
          path: op.path,
          ...(op.to !== undefined ? { to: op.to } : {}),
          ...(op.index !== undefined ? { index: op.index } : {}),
          ...(op.before !== undefined ? { before: op.before } : {}),
          ...(op.after !== undefined ? { after: op.after } : {}),
          ...(op.trackChangeAuthor !== undefined
            ? { props: { 'trackChange.author': op.trackChangeAuthor } }
            : {}),
        };
      case 'swap':
        return {
          command: 'swap',
          path: op.path1,
          path2: op.path2,
        };
    }
  });
}
