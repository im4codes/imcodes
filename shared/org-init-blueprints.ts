import {
  ORG_UNIT_KINDS,
  ORG_UNIT_MAX_DEPTH,
  type OrgUnitKind,
} from './org-units.js';

/** Neutral structural blueprints for initializing an organization unit tree. */

export const ORG_INIT_BLUEPRINT_IDS = {
  FLAT_DEPARTMENTS: 'flat_departments',
  TWO_TIER_SUBSIDIARY_DEPARTMENTS: 'two_tier_subsidiary_departments',
  SOFTWARE_DELIVERY_ORG: 'software_delivery_org',
  BLANK_CUSTOM: 'blank_custom',
} as const;

export type OrgInitBlueprintId =
  typeof ORG_INIT_BLUEPRINT_IDS[keyof typeof ORG_INIT_BLUEPRINT_IDS];

export interface OrgInitBlueprintNode {
  refId: string;
  parentRefId: string | null;
  kind: OrgUnitKind;
  nameKey: string;
  identityKey: string;
  sortOrder: number;
  recommendedSpawnMain: boolean;
}

export interface OrgInitBlueprint {
  id: OrgInitBlueprintId;
  titleKey: string;
  descriptionKey: string;
  nodes: readonly OrgInitBlueprintNode[];
}

export const ORG_INIT_BLUEPRINTS: readonly OrgInitBlueprint[] = Object.freeze([
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.FLAT_DEPARTMENTS,
    titleKey: 'orgUnits.blueprints.flatDepartments.title',
    descriptionKey: 'orgUnits.blueprints.flatDepartments.description',
    nodes: Object.freeze([
      Object.freeze({
        refId: 'root',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.flatDepartments.nodes.root.name',
        identityKey: 'orgUnits.blueprints.flatDepartments.nodes.root.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'engineering',
        parentRefId: 'root',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.flatDepartments.nodes.engineering.name',
        identityKey: 'orgUnits.blueprints.flatDepartments.nodes.engineering.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'product',
        parentRefId: 'root',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.flatDepartments.nodes.product.name',
        identityKey: 'orgUnits.blueprints.flatDepartments.nodes.product.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'operations',
        parentRefId: 'root',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.flatDepartments.nodes.operations.name',
        identityKey: 'orgUnits.blueprints.flatDepartments.nodes.operations.identity',
        sortOrder: 30,
        recommendedSpawnMain: true,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.TWO_TIER_SUBSIDIARY_DEPARTMENTS,
    titleKey: 'orgUnits.blueprints.twoTierSubsidiary.title',
    descriptionKey: 'orgUnits.blueprints.twoTierSubsidiary.description',
    nodes: Object.freeze([
      Object.freeze({
        refId: 'group',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.group.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.group.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'subsidiary_a',
        parentRefId: 'group',
        kind: ORG_UNIT_KINDS.SUBSIDIARY,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subsidiaryA.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subsidiaryA.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'sub_a_eng',
        parentRefId: 'subsidiary_a',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subAEng.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subAEng.identity',
        sortOrder: 11,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'sub_a_ops',
        parentRefId: 'subsidiary_a',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subAOps.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subAOps.identity',
        sortOrder: 12,
        recommendedSpawnMain: false,
      }),
      Object.freeze({
        refId: 'subsidiary_b',
        parentRefId: 'group',
        kind: ORG_UNIT_KINDS.SUBSIDIARY,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subsidiaryB.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subsidiaryB.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'sub_b_delivery',
        parentRefId: 'subsidiary_b',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subBDelivery.name',
        identityKey: 'orgUnits.blueprints.twoTierSubsidiary.nodes.subBDelivery.identity',
        sortOrder: 21,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.SOFTWARE_DELIVERY_ORG,
    titleKey: 'orgUnits.blueprints.softwareDelivery.title',
    descriptionKey: 'orgUnits.blueprints.softwareDelivery.description',
    nodes: Object.freeze([
      Object.freeze({
        refId: 'org',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.org.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.org.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'platform_div',
        parentRefId: 'org',
        kind: ORG_UNIT_KINDS.DIVISION,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.platformDiv.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.platformDiv.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'backend_dept',
        parentRefId: 'platform_div',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.backendDept.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.backendDept.identity',
        sortOrder: 11,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'infra_team',
        parentRefId: 'backend_dept',
        kind: ORG_UNIT_KINDS.TEAM,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.infraTeam.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.infraTeam.identity',
        sortOrder: 12,
        recommendedSpawnMain: false,
      }),
      Object.freeze({
        refId: 'client_div',
        parentRefId: 'org',
        kind: ORG_UNIT_KINDS.DIVISION,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.clientDiv.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.clientDiv.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'qa_team',
        parentRefId: 'org',
        kind: ORG_UNIT_KINDS.TEAM,
        nameKey: 'orgUnits.blueprints.softwareDelivery.nodes.qaTeam.name',
        identityKey: 'orgUnits.blueprints.softwareDelivery.nodes.qaTeam.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.BLANK_CUSTOM,
    titleKey: 'orgUnits.blueprints.blankCustom.title',
    descriptionKey: 'orgUnits.blueprints.blankCustom.description',
    nodes: Object.freeze([
      Object.freeze({
        refId: 'root',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.blankCustom.nodes.root.name',
        identityKey: 'orgUnits.blueprints.blankCustom.nodes.root.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
    ]),
  }),
]);

export function listOrgInitBlueprints(): readonly OrgInitBlueprint[] {
  return ORG_INIT_BLUEPRINTS;
}

export function getOrgInitBlueprintById(id: string): OrgInitBlueprint | undefined {
  return ORG_INIT_BLUEPRINTS.find((blueprint) => blueprint.id === id);
}

export function validateOrgInitBlueprint(
  blueprint: OrgInitBlueprint,
): { ok: true } | { ok: false; reason: string } {
  if (!blueprint.id || !blueprint.titleKey || !blueprint.descriptionKey) {
    return { ok: false, reason: 'blueprint_metadata_missing' };
  }
  if (!Array.isArray(blueprint.nodes) || blueprint.nodes.length === 0) {
    return { ok: false, reason: 'blueprint_nodes_empty' };
  }
  const byRef = new Map<string, OrgInitBlueprintNode>();
  for (const node of blueprint.nodes) {
    if (!node.refId || !node.nameKey || !node.identityKey) {
      return { ok: false, reason: 'node_metadata_missing' };
    }
    if (byRef.has(node.refId)) {
      return { ok: false, reason: 'duplicate_ref_id' };
    }
    byRef.set(node.refId, node);
  }
  for (const node of blueprint.nodes) {
    if (node.parentRefId !== null && !byRef.has(node.parentRefId)) {
      return { ok: false, reason: 'missing_parent_ref' };
    }
  }
  for (const node of blueprint.nodes) {
    let depth = 0;
    let cursor: string | null = node.refId;
    const seen = new Set<string>();
    while (cursor !== null) {
      if (seen.has(cursor)) return { ok: false, reason: 'cycle_detected' };
      seen.add(cursor);
      const cur = byRef.get(cursor);
      if (!cur) return { ok: false, reason: 'missing_parent_ref' };
      depth += 1;
      if (depth > ORG_UNIT_MAX_DEPTH) return { ok: false, reason: 'max_depth_exceeded' };
      cursor = cur.parentRefId;
    }
  }
  return { ok: true };
}
