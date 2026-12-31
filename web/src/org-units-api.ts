import {
  ORG_UNIT_API_PATH,
  ORG_UNIT_BATCH_INIT_API_PATH,
  ORG_UNIT_BINDINGS_API_PATH,
  ORG_UNIT_DELETE_MODES,
  type OrgUnitBatchInitNodeInput,
  type OrgUnitBatchInitResult,
  type OrgUnitBinding,
  type OrgUnitBindingTargetType,
  type OrgUnitDeleteMode,
  type OrgUnitKind,
  type OrgUnitRecord,
  type OrgUnitTreeSnapshot,
} from '@shared/org-units.js';
import { apiFetch } from './api.js';

export interface CreateOrgUnitInput {
  parentId?: string | null;
  kind: OrgUnitKind;
  name: string;
  icon?: string | null;
  sortOrder?: number;
  headServerId?: string | null;
  headSessionKey?: string | null;
  identityContent?: string;
}

export interface UpdateOrgUnitInput {
  parentId?: string | null;
  kind?: OrgUnitKind;
  name?: string;
  icon?: string | null;
  sortOrder?: number;
  headServerId?: string | null;
  headSessionKey?: string | null;
  identityContent?: string;
}

export interface OrgUnitMutationResult {
  unit: OrgUnitRecord;
  snapshot: OrgUnitTreeSnapshot;
}

export interface OrgUnitDeleteResult {
  deletedIds?: string[];
  deletedCount?: number;
  snapshot: OrgUnitTreeSnapshot;
}

export interface UpsertOrgUnitBindingInput {
  targetType: OrgUnitBindingTargetType;
  targetKey: string;
  unitId: string | null;
}

export interface OrgUnitBindingMutationResult {
  binding: OrgUnitBinding | null;
  snapshot: OrgUnitTreeSnapshot;
}

export async function fetchOrgUnitTreeSnapshot(): Promise<OrgUnitTreeSnapshot> {
  return apiFetch<OrgUnitTreeSnapshot>(ORG_UNIT_API_PATH, { method: 'GET' });
}

export async function createOrgUnitApi(input: CreateOrgUnitInput): Promise<OrgUnitMutationResult> {
  return apiFetch<OrgUnitMutationResult>(ORG_UNIT_API_PATH, {
    method: 'POST',
    body: JSON.stringify(input),
  });
}

export async function updateOrgUnitApi(
  unitId: string,
  patch: UpdateOrgUnitInput,
): Promise<OrgUnitMutationResult> {
  return apiFetch<OrgUnitMutationResult>(`${ORG_UNIT_API_PATH}/${encodeURIComponent(unitId)}`, {
    method: 'PATCH',
    body: JSON.stringify(patch),
  });
}

export async function deleteOrgUnitApi(
  unitId: string,
  mode: OrgUnitDeleteMode = ORG_UNIT_DELETE_MODES.REPARENT,
): Promise<OrgUnitDeleteResult> {
  const qs = `?mode=${encodeURIComponent(mode)}`;
  return apiFetch<OrgUnitDeleteResult>(`${ORG_UNIT_API_PATH}/${encodeURIComponent(unitId)}${qs}`, {
    method: 'DELETE',
  });
}

export async function upsertOrgUnitBindingApi(
  input: UpsertOrgUnitBindingInput,
): Promise<OrgUnitBindingMutationResult> {
  return apiFetch<OrgUnitBindingMutationResult>(ORG_UNIT_BINDINGS_API_PATH, {
    method: 'PUT',
    body: JSON.stringify(input),
  });
}

export async function batchInitOrgUnitsApi(
  nodes: readonly OrgUnitBatchInitNodeInput[],
): Promise<OrgUnitBatchInitResult> {
  return apiFetch<OrgUnitBatchInitResult>(ORG_UNIT_BATCH_INIT_API_PATH, {
    method: 'POST',
    body: JSON.stringify({ nodes }),
  });
}
