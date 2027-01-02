/**
 * Filesystem store for local Mini-Apps under `imcodesStatePath('apps')`.
 * Enforces atomic tmp+rename writes, serialized registry mutations, and
 * strict realpath/symlink containment on every path operation.
 */
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  MINI_APPS_FILES,
  MINI_APPS_LIMITS,
  MINI_APPS_MANIFEST_VERSION,
  MiniAppError,
  isValidMiniAppId,
  normalizeMiniAppManifest,
  sanitizeMiniAppStaticEnv,
  validateMiniAppHttpPath,
  validateMiniAppRelativeEntryPath,
  type MiniAppBookmarkConfig,
  type MiniAppManifest,
  type MiniAppRegistry,
  type MiniAppRegistryEntry,
} from '../../../shared/mini-apps.js';
import { imcodesStateDir, imcodesStatePath } from '../../util/imcodes-state-dir.js';

let tempWriteSeq = 0;

function isInsideOrEqual(baseReal: string, candidate: string): boolean {
  const rel = relative(baseReal, candidate);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function writeFileAtomic(targetPath: string, content: string | Buffer): void {
  const parent = dirname(targetPath);
  mkdirSync(parent, { recursive: true });
  tempWriteSeq += 1;
  const tmpPath = join(parent, `.tmp-${process.pid}-${tempWriteSeq}-${randomBytes(4).toString('hex')}`);
  try {
    writeFileSync(tmpPath, content);
    if (process.platform !== 'win32') {
      try { chmodSync(tmpPath, 0o600); } catch { /* best effort */ }
    }
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try { unlinkSync(tmpPath); } catch { /* ignore cleanup error */ }
    throw err;
  }
}

function writeJsonAtomic(targetPath: string, value: unknown): void {
  writeFileAtomic(targetPath, `${JSON.stringify(value, null, 2)}\n`);
}

function readJsonFile(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8'));
}

/**
 * Verifies that `targetPath` is lexically inside `baseDirReal` and that no
 * existing path component below `baseDirReal` is a symlink or escapes `baseDirReal`.
 */
export function assertNoSymlinkEscape(
  baseDirReal: string,
  targetPath: string,
  opts?: { allowEqual?: boolean },
): string {
  const resolvedBase = realpathSync(baseDirReal);
  const resolvedTarget = resolve(resolvedBase, targetPath);
  const rel = relative(resolvedBase, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new MiniAppError('invalid_path', `Path escapes base directory: ${targetPath}`);
  }
  if (!rel) {
    if (opts?.allowEqual) return resolvedBase;
    throw new MiniAppError('invalid_path', 'Path must point inside base directory');
  }

  const segments = rel.split(/[\\/]+/).filter(Boolean);
  let current = resolvedBase;
  for (const segment of segments) {
    current = join(current, segment);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      throw new MiniAppError('symlink_escape', `Symlink is not allowed inside mini-app directory: ${rel}`);
    }
    const currentReal = realpathSync(current);
    if (!isInsideOrEqual(resolvedBase, currentReal)) {
      throw new MiniAppError('symlink_escape', `Resolved path escapes base directory: ${rel}`);
    }
  }
  return resolvedTarget;
}

export interface CreateMiniAppInput {
  id: string;
  name: string;
  version?: string;
  description?: string;
  entry?: string;
  port: number;
  healthPath?: string;
  schemaPath?: string;
  autoStart?: boolean;
  env?: Record<string, string>;
  bookmark?: MiniAppBookmarkConfig;
  bookmarkId?: string;
  files: Record<string, string | Buffer>;
}

export interface UpdateMiniAppPatch {
  name?: string;
  version?: string;
  description?: string;
  entry?: string;
  port?: number;
  healthPath?: string;
  schemaPath?: string;
  autoStart?: boolean;
  env?: Record<string, string>;
  bookmark?: MiniAppBookmarkConfig;
  bookmarkId?: string | null;
}

export class MiniAppStore {
  private opQueue: Promise<unknown> = Promise.resolve();

  private serialize<T>(fn: () => Promise<T> | T): Promise<T> {
    const run = this.opQueue.then(fn, fn);
    this.opQueue = run.catch(() => undefined);
    return run;
  }

  getAppsRootDir(): string {
    return imcodesStatePath('apps');
  }

  ensureAppsRootReal(): string {
    const stateDir = imcodesStateDir();
    mkdirSync(stateDir, { recursive: true });
    const stateDirReal = realpathSync(stateDir);
    const root = assertNoSymlinkEscape(stateDirReal, join(stateDirReal, 'apps'));
    if (existsSync(root)) {
      const st = lstatSync(root);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new MiniAppError('symlink_escape', 'Mini-apps root path is not a regular directory');
      }
    } else {
      mkdirSync(root, { recursive: true });
      assertNoSymlinkEscape(stateDirReal, root);
    }
    if (process.platform !== 'win32') {
      try { chmodSync(root, 0o700); } catch { /* best effort */ }
    }
    return realpathSync(root);
  }

  getRegistryPath(): string {
    return join(this.getAppsRootDir(), MINI_APPS_FILES.REGISTRY);
  }

  getAppDirPath(appId: string): string {
    if (!isValidMiniAppId(appId)) {
      throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(appId)}`);
    }
    return join(this.getAppsRootDir(), appId);
  }

  resolveSafeAppDir(appId: string, opts?: { mustExist?: boolean }): string {
    if (!isValidMiniAppId(appId)) {
      throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(appId)}`);
    }
    const rootReal = this.ensureAppsRootReal();
    const candidate = join(rootReal, appId);
    const checked = assertNoSymlinkEscape(rootReal, candidate);
    if (opts?.mustExist && !existsSync(checked)) {
      throw new MiniAppError('app_not_found', `Mini-app not found: ${appId}`);
    }
    if (existsSync(checked)) {
      const st = lstatSync(checked);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new MiniAppError('symlink_escape', `Mini-app path is not a regular directory: ${appId}`);
      }
    }
    return realpathSync(checked);
  }

  resolveAppSubpath(appId: string, relPath: string, opts?: { mustExist?: boolean }): string {
    const validated = validateMiniAppRelativeEntryPath(relPath);
    if (!validated.ok) {
      throw new MiniAppError('invalid_path', validated.error);
    }
    const appDirReal = this.resolveSafeAppDir(appId, { mustExist: true });
    const full = assertNoSymlinkEscape(appDirReal, join(appDirReal, validated.value));
    if (opts?.mustExist && !existsSync(full)) {
      throw new MiniAppError('invalid_path', `Mini-app path does not exist: ${validated.value}`);
    }
    return full;
  }

  resolveAppEntryPath(manifest: MiniAppManifest): string {
    return this.resolveAppSubpath(manifest.id, manifest.entry, { mustExist: true });
  }

  resolveAppDataDir(appId: string, opts?: { create?: boolean }): string {
    const appDirReal = this.resolveSafeAppDir(appId, { mustExist: true });
    const dataDir = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.DATA_DIR));
    if (opts?.create) {
      mkdirSync(dataDir, { recursive: true });
      assertNoSymlinkEscape(appDirReal, dataDir);
    }
    return dataDir;
  }

  resolveAppLogsDir(appId: string, opts?: { create?: boolean }): string {
    const appDirReal = this.resolveSafeAppDir(appId, { mustExist: true });
    const logsDir = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.LOGS_DIR));
    if (opts?.create) {
      mkdirSync(logsDir, { recursive: true });
      assertNoSymlinkEscape(appDirReal, logsDir);
    }
    return logsDir;
  }

  private readRegistryUnlocked(): MiniAppRegistry {
    const rootReal = this.ensureAppsRootReal();
    const regPath = assertNoSymlinkEscape(rootReal, join(rootReal, MINI_APPS_FILES.REGISTRY));
    if (!existsSync(regPath)) {
      return { version: MINI_APPS_MANIFEST_VERSION, apps: {} };
    }
    const raw = readJsonFile(regPath) as Partial<MiniAppRegistry>;
    const apps: Record<string, MiniAppRegistryEntry> = {};
    if (raw && typeof raw === 'object' && raw.apps && typeof raw.apps === 'object') {
      for (const [id, entry] of Object.entries(raw.apps)) {
        if (!isValidMiniAppId(id) || !entry || typeof entry !== 'object') continue;
        if (typeof entry.port !== 'number' || !Number.isInteger(entry.port)) continue;
        apps[id] = {
          id,
          name: typeof entry.name === 'string' ? entry.name : id,
          port: entry.port,
          entry: typeof entry.entry === 'string' ? entry.entry : MINI_APPS_LIMITS.DEFAULT_ENTRY,
          autoStart: Boolean(entry.autoStart),
          updatedAt: typeof entry.updatedAt === 'number' ? entry.updatedAt : Date.now(),
        };
      }
    }
    return { version: MINI_APPS_MANIFEST_VERSION, apps };
  }

  private writeRegistryUnlocked(registry: MiniAppRegistry): void {
    const rootReal = this.ensureAppsRootReal();
    const regPath = assertNoSymlinkEscape(rootReal, join(rootReal, MINI_APPS_FILES.REGISTRY));
    writeJsonAtomic(regPath, registry);
  }

  private readManifestUnlocked(appId: string): MiniAppManifest {
    const appDirReal = this.resolveSafeAppDir(appId, { mustExist: true });
    const manifestPath = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.MANIFEST));
    if (!existsSync(manifestPath)) {
      throw new MiniAppError('invalid_manifest', `Missing ${MINI_APPS_FILES.MANIFEST} for mini-app ${appId}`);
    }
    const raw = readJsonFile(manifestPath);
    const normalized = normalizeMiniAppManifest(raw);
    if (!normalized.ok) {
      throw new MiniAppError(normalized.code, normalized.error);
    }
    if (normalized.value.id !== appId) {
      throw new MiniAppError('invalid_manifest', `Manifest id "${normalized.value.id}" does not match directory "${appId}"`);
    }
    return normalized.value;
  }

  private writeManifestUnlocked(manifest: MiniAppManifest): void {
    const appDirReal = this.resolveSafeAppDir(manifest.id, { mustExist: true });
    const manifestPath = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.MANIFEST));
    writeJsonAtomic(manifestPath, manifest);
  }

  async readRegistry(): Promise<MiniAppRegistry> {
    return this.serialize(() => this.readRegistryUnlocked());
  }

  async listApps(): Promise<MiniAppManifest[]> {
    return this.serialize(() => {
      const registry = this.readRegistryUnlocked();
      const manifests: MiniAppManifest[] = [];
      for (const id of Object.keys(registry.apps).sort()) {
        try {
          manifests.push(this.readManifestUnlocked(id));
        } catch {
          // Skip broken or externally removed entries during listing so one bad app never breaks all others.
        }
      }
      return manifests;
    });
  }

  async getApp(appId: string): Promise<MiniAppManifest> {
    return this.serialize(() => this.readManifestUnlocked(appId));
  }

  async createApp(input: CreateMiniAppInput): Promise<MiniAppManifest> {
    return this.serialize(() => {
      const now = Date.now();
      const normalized = normalizeMiniAppManifest({
        manifestVersion: MINI_APPS_MANIFEST_VERSION,
        id: input.id,
        name: input.name,
        version: input.version,
        description: input.description,
        entry: input.entry ?? MINI_APPS_LIMITS.DEFAULT_ENTRY,
        port: input.port,
        healthPath: input.healthPath,
        schemaPath: input.schemaPath,
        autoStart: input.autoStart ?? false,
        env: input.env ?? {},
        ...(input.bookmark ? { bookmark: input.bookmark } : {}),
        ...(input.bookmarkId ? { bookmarkId: input.bookmarkId } : {}),
        createdAt: now,
        updatedAt: now,
      }, now);
      if (!normalized.ok) {
        throw new MiniAppError(normalized.code, normalized.error);
      }
      const manifest = normalized.value;

      // Validate every file path before touching disk.
      const validatedFiles: Array<{ relPath: string; content: string | Buffer }> = [];
      for (const [relPath, content] of Object.entries(input.files)) {
        const check = validateMiniAppRelativeEntryPath(relPath);
        if (!check.ok) {
          throw new MiniAppError('invalid_path', check.error);
        }
        if (check.value === MINI_APPS_FILES.MANIFEST) {
          throw new MiniAppError('invalid_path', `Refusing to overwrite reserved ${MINI_APPS_FILES.MANIFEST}`);
        }
        validatedFiles.push({ relPath: check.value, content });
      }
      if (!validatedFiles.some((f) => f.relPath === manifest.entry)) {
        throw new MiniAppError('invalid_path', `Entry file "${manifest.entry}" is missing from app files`);
      }

      const rootReal = this.ensureAppsRootReal();
      const targetDir = assertNoSymlinkEscape(rootReal, join(rootReal, manifest.id));
      if (existsSync(targetDir)) {
        throw new MiniAppError('app_exists', `Mini-app already exists: ${manifest.id}`);
      }

      const stagingDir = join(rootReal, `.staging-${manifest.id}-${randomBytes(6).toString('hex')}`);
      mkdirSync(stagingDir, { recursive: true });
      try {
        const stagingReal = realpathSync(stagingDir);
        for (const file of validatedFiles) {
          const dest = assertNoSymlinkEscape(stagingReal, join(stagingReal, file.relPath));
          writeFileAtomic(dest, file.content);
        }
        mkdirSync(assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.DATA_DIR)), { recursive: true });
        mkdirSync(assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.LOGS_DIR)), { recursive: true });
        writeJsonAtomic(assertNoSymlinkEscape(stagingReal, join(stagingReal, MINI_APPS_FILES.MANIFEST)), manifest);

        renameSync(stagingDir, targetDir);

        try {
          const registry = this.readRegistryUnlocked();
          registry.apps[manifest.id] = {
            id: manifest.id,
            name: manifest.name,
            port: manifest.port!,
            entry: manifest.entry,
            autoStart: manifest.autoStart,
            updatedAt: manifest.updatedAt,
          };
          this.writeRegistryUnlocked(registry);
        } catch (err) {
          rmSync(targetDir, { recursive: true, force: true });
          throw err;
        }
        return manifest;
      } catch (err) {
        rmSync(stagingDir, { recursive: true, force: true });
        throw err;
      }
    });
  }

  async updateApp(appId: string, patch: UpdateMiniAppPatch): Promise<MiniAppManifest> {
    return this.serialize(() => {
      const existing = this.readManifestUnlocked(appId);
      const nextRaw: Record<string, unknown> = {
        ...existing,
        updatedAt: Date.now(),
      };
      if (patch.name !== undefined) nextRaw.name = patch.name;
      if (patch.version !== undefined) nextRaw.version = patch.version;
      if (patch.description !== undefined) nextRaw.description = patch.description;
      if (patch.entry !== undefined) {
        const check = validateMiniAppRelativeEntryPath(patch.entry);
        if (!check.ok) throw new MiniAppError('invalid_path', check.error);
        nextRaw.entry = check.value;
      }
      if (patch.port !== undefined) nextRaw.port = patch.port;
      if (patch.healthPath !== undefined) {
        const check = validateMiniAppHttpPath(patch.healthPath, MINI_APPS_LIMITS.DEFAULT_HEALTH_PATH);
        if (!check.ok) throw new MiniAppError('invalid_manifest', check.error);
        nextRaw.healthPath = check.value;
      }
      if (patch.schemaPath !== undefined) {
        const check = validateMiniAppHttpPath(patch.schemaPath, MINI_APPS_LIMITS.DEFAULT_SCHEMA_PATH);
        if (!check.ok) throw new MiniAppError('invalid_manifest', check.error);
        nextRaw.schemaPath = check.value;
      }
      if (patch.autoStart !== undefined) nextRaw.autoStart = patch.autoStart;
      if (patch.env !== undefined) {
        nextRaw.env = sanitizeMiniAppStaticEnv(patch.env).env;
      }
      if (patch.bookmark !== undefined) {
        nextRaw.bookmark = patch.bookmark;
      }
      if (patch.bookmarkId === null) {
        delete nextRaw.bookmarkId;
      } else if (patch.bookmarkId !== undefined) {
        nextRaw.bookmarkId = patch.bookmarkId;
      }
      const normalized = normalizeMiniAppManifest(nextRaw);
      if (!normalized.ok) {
        throw new MiniAppError(normalized.code, normalized.error);
      }
      const updated = normalized.value;
      const registry = this.readRegistryUnlocked();
      if (patch.port !== undefined) {
        for (const [otherId, entry] of Object.entries(registry.apps)) {
          if (otherId !== appId && entry.port === updated.port) {
            throw new MiniAppError(
              'port_conflict',
              `Port ${updated.port} is already reserved by mini-app ${otherId}`,
            );
          }
        }
      }

      const previousEntry = registry.apps[appId];
      this.writeManifestUnlocked(updated);
      try {
        registry.apps[appId] = {
          id: updated.id,
          name: updated.name,
          port: updated.port ?? existing.port ?? 0,
          entry: updated.entry,
          autoStart: updated.autoStart,
          updatedAt: updated.updatedAt,
        };
        this.writeRegistryUnlocked(registry);
      } catch (err) {
        // Roll back app.json so manifest and registry never diverge.
        try { this.writeManifestUnlocked(existing); } catch { /* preserve original error */ }
        if (previousEntry) registry.apps[appId] = previousEntry;
        else delete registry.apps[appId];
        throw err;
      }
      return updated;
    });
  }

  async removeAppDir(appId: string): Promise<void> {
    return this.serialize(() => {
      if (!isValidMiniAppId(appId)) {
        throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(appId)}`);
      }
      const rootReal = this.ensureAppsRootReal();
      const targetDir = assertNoSymlinkEscape(rootReal, join(rootReal, appId));
      if (existsSync(targetDir)) {
        const st = lstatSync(targetDir);
        if (st.isSymbolicLink() || !st.isDirectory()) {
          throw new MiniAppError('symlink_escape', `Refusing to remove non-directory or symlink path: ${appId}`);
        }
        rmSync(targetDir, { recursive: true, force: true });
      }
      const registry = this.readRegistryUnlocked();
      if (appId in registry.apps) {
        delete registry.apps[appId];
        this.writeRegistryUnlocked(registry);
      }
    });
  }

  async registerDeployedManifest(manifest: MiniAppManifest): Promise<MiniAppRegistryEntry | null> {
    return this.serialize(() => {
      if (!isValidMiniAppId(manifest.id)) {
        throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(manifest.id)}`);
      }
      const registry = this.readRegistryUnlocked();
      if (manifest.port !== undefined) {
        for (const [otherId, entry] of Object.entries(registry.apps)) {
          if (otherId !== manifest.id && entry.port === manifest.port) {
            throw new MiniAppError(
              'port_conflict',
              `Port ${manifest.port} is already reserved by mini-app ${otherId}`,
            );
          }
        }
      }
      const previous = registry.apps[manifest.id] ?? null;
      const appDirReal = this.resolveSafeAppDir(manifest.id, { mustExist: true });
      const manifestPath = assertNoSymlinkEscape(appDirReal, join(appDirReal, MINI_APPS_FILES.MANIFEST));
      const hadPrevManifestFile = existsSync(manifestPath);
      const prevManifestBytes = hadPrevManifestFile ? readFileSync(manifestPath) : null;

      this.writeManifestUnlocked(manifest);
      try {
        registry.apps[manifest.id] = {
          id: manifest.id,
          name: manifest.name,
          port: manifest.port ?? previous?.port ?? 0,
          entry: manifest.entry,
          autoStart: manifest.autoStart,
          updatedAt: manifest.updatedAt,
        };
        this.writeRegistryUnlocked(registry);
        return previous;
      } catch (err) {
        // Restore prior app.json (or remove newly created one) and registry snapshot on failure.
        try {
          if (hadPrevManifestFile && prevManifestBytes !== null) {
            writeFileAtomic(manifestPath, prevManifestBytes);
          } else if (existsSync(manifestPath)) {
            unlinkSync(manifestPath);
          }
        } catch { /* preserve original error */ }
        if (previous) registry.apps[manifest.id] = previous;
        else delete registry.apps[manifest.id];
        throw err;
      }
    });
  }

  async restoreRegistryEntry(appId: string, entry: MiniAppRegistryEntry | null): Promise<void> {
    return this.serialize(() => {
      if (!isValidMiniAppId(appId)) {
        throw new MiniAppError('invalid_app_id', `Invalid mini-app id: ${String(appId)}`);
      }
      const registry = this.readRegistryUnlocked();
      if (entry) {
        registry.apps[appId] = entry;
      } else {
        delete registry.apps[appId];
      }
      this.writeRegistryUnlocked(registry);
    });
  }
}
