import { DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID } from './advisory-council.js';
import {
  ORG_UNIT_KINDS,
  ORG_UNIT_MAX_DEPTH,
  type OrgUnitKind,
} from './org-units.js';

/** Structural blueprints for initializing an organization unit tree (OPC 2.0 + engineering). */

export const ORG_INIT_BLUEPRINT_IDS = {
  FOREIGN_TRADE_SOHO: 'foreign_trade_soho',
  ECOMMERCE_STORE: 'ecommerce_store',
  CONTENT_MEDIA: 'content_media',
  CONSULTING_AGENCY: 'consulting_agency',
  INDIE_SAAS: 'indie_saas',
  GENERAL_OWNER: 'general_owner',
  FLAT_DEPARTMENTS: 'flat_departments',
  TWO_TIER_SUBSIDIARY_DEPARTMENTS: 'two_tier_subsidiary_departments',
  SOFTWARE_DELIVERY_ORG: 'software_delivery_org',
  BLANK_CUSTOM: 'blank_custom',
} as const;

export type OrgInitBlueprintId =
  typeof ORG_INIT_BLUEPRINT_IDS[keyof typeof ORG_INIT_BLUEPRINT_IDS];

export type OrgInitBlueprintAudience = 'opc_business' | 'engineering' | 'custom';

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
  audience?: OrgInitBlueprintAudience;
  icon?: string;
  defaultRootCouncilTemplateId?: string;
  workbenchRefIds?: readonly string[];
  starterPromptKeys?: readonly string[];
  nodes: readonly OrgInitBlueprintNode[];
}

export const ORG_INIT_BLUEPRINTS: readonly OrgInitBlueprint[] = Object.freeze([
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.FOREIGN_TRADE_SOHO,
    titleKey: 'orgUnits.blueprints.foreignTradeSoho.title',
    descriptionKey: 'orgUnits.blueprints.foreignTradeSoho.description',
    audience: 'opc_business',
    icon: 'globe',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'outbound_sales', 'sourcing_quote']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.foreignTradeSoho.starterPrompts.leadOutreach',
      'orgUnits.blueprints.foreignTradeSoho.starterPrompts.piQuote',
      'orgUnits.blueprints.foreignTradeSoho.starterPrompts.shipmentCheck',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'outbound_sales',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.outboundSales.name',
        identityKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.outboundSales.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'sourcing_quote',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.sourcingQuote.name',
        identityKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.sourcingQuote.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'docs_logistics_risk',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.docsLogisticsRisk.name',
        identityKey: 'orgUnits.blueprints.foreignTradeSoho.nodes.docsLogisticsRisk.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.ECOMMERCE_STORE,
    titleKey: 'orgUnits.blueprints.ecommerceStore.title',
    descriptionKey: 'orgUnits.blueprints.ecommerceStore.description',
    audience: 'opc_business',
    icon: 'store',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'merchandising_visuals', 'growth_support']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.ecommerceStore.starterPrompts.productPick',
      'orgUnits.blueprints.ecommerceStore.starterPrompts.adRoiReview',
      'orgUnits.blueprints.ecommerceStore.starterPrompts.afterSalesReply',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.ecommerceStore.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.ecommerceStore.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'merchandising_visuals',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.ecommerceStore.nodes.merchandisingVisuals.name',
        identityKey: 'orgUnits.blueprints.ecommerceStore.nodes.merchandisingVisuals.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'growth_support',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.ecommerceStore.nodes.growthSupport.name',
        identityKey: 'orgUnits.blueprints.ecommerceStore.nodes.growthSupport.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'supply_finance',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.ecommerceStore.nodes.supplyFinance.name',
        identityKey: 'orgUnits.blueprints.ecommerceStore.nodes.supplyFinance.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.CONTENT_MEDIA,
    titleKey: 'orgUnits.blueprints.contentMedia.title',
    descriptionKey: 'orgUnits.blueprints.contentMedia.description',
    audience: 'opc_business',
    icon: 'video',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'trend_editorial', 'production_distribution']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.contentMedia.starterPrompts.weeklyTopics',
      'orgUnits.blueprints.contentMedia.starterPrompts.repurposePost',
      'orgUnits.blueprints.contentMedia.starterPrompts.sponsorQuote',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.contentMedia.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.contentMedia.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'trend_editorial',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.contentMedia.nodes.trendEditorial.name',
        identityKey: 'orgUnits.blueprints.contentMedia.nodes.trendEditorial.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'production_distribution',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.contentMedia.nodes.productionDistribution.name',
        identityKey: 'orgUnits.blueprints.contentMedia.nodes.productionDistribution.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'monetization_finance',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.contentMedia.nodes.monetizationFinance.name',
        identityKey: 'orgUnits.blueprints.contentMedia.nodes.monetizationFinance.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.CONSULTING_AGENCY,
    titleKey: 'orgUnits.blueprints.consultingAgency.title',
    descriptionKey: 'orgUnits.blueprints.consultingAgency.description',
    audience: 'opc_business',
    icon: 'briefcase',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'bizdev_proposal', 'delivery_knowledge']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.consultingAgency.starterPrompts.clientProposal',
      'orgUnits.blueprints.consultingAgency.starterPrompts.deliveryPlan',
      'orgUnits.blueprints.consultingAgency.starterPrompts.renewalCheck',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.consultingAgency.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.consultingAgency.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'bizdev_proposal',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.consultingAgency.nodes.bizdevProposal.name',
        identityKey: 'orgUnits.blueprints.consultingAgency.nodes.bizdevProposal.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'delivery_knowledge',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.consultingAgency.nodes.deliveryKnowledge.name',
        identityKey: 'orgUnits.blueprints.consultingAgency.nodes.deliveryKnowledge.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'billing_renewal',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.consultingAgency.nodes.billingRenewal.name',
        identityKey: 'orgUnits.blueprints.consultingAgency.nodes.billingRenewal.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.INDIE_SAAS,
    titleKey: 'orgUnits.blueprints.indieSaas.title',
    descriptionKey: 'orgUnits.blueprints.indieSaas.description',
    audience: 'opc_business',
    icon: 'rocket',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'product_rd_qa', 'growth_support']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.indieSaas.starterPrompts.shipFeature',
      'orgUnits.blueprints.indieSaas.starterPrompts.landingPage',
      'orgUnits.blueprints.indieSaas.starterPrompts.opsAudit',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.indieSaas.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.indieSaas.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'product_rd_qa',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.indieSaas.nodes.productRdQa.name',
        identityKey: 'orgUnits.blueprints.indieSaas.nodes.productRdQa.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'growth_support',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.indieSaas.nodes.growthSupport.name',
        identityKey: 'orgUnits.blueprints.indieSaas.nodes.growthSupport.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'cloud_ops_security',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.indieSaas.nodes.cloudOpsSecurity.name',
        identityKey: 'orgUnits.blueprints.indieSaas.nodes.cloudOpsSecurity.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.GENERAL_OWNER,
    titleKey: 'orgUnits.blueprints.generalOwner.title',
    descriptionKey: 'orgUnits.blueprints.generalOwner.description',
    audience: 'opc_business',
    icon: 'building',
    defaultRootCouncilTemplateId: DEFAULT_OPC_ROOT_COUNCIL_TEMPLATE_ID,
    workbenchRefIds: Object.freeze(['hq', 'business_clients', 'admin_ops_finance']),
    starterPromptKeys: Object.freeze([
      'orgUnits.blueprints.generalOwner.starterPrompts.dailyPriorities',
      'orgUnits.blueprints.generalOwner.starterPrompts.delegateTask',
      'orgUnits.blueprints.generalOwner.starterPrompts.expenseOrganize',
    ]),
    nodes: Object.freeze([
      Object.freeze({
        refId: 'hq',
        parentRefId: null,
        kind: ORG_UNIT_KINDS.GROUP,
        nameKey: 'orgUnits.blueprints.generalOwner.nodes.hq.name',
        identityKey: 'orgUnits.blueprints.generalOwner.nodes.hq.identity',
        sortOrder: 0,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'business_clients',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.generalOwner.nodes.businessClients.name',
        identityKey: 'orgUnits.blueprints.generalOwner.nodes.businessClients.identity',
        sortOrder: 10,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'admin_ops_finance',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.generalOwner.nodes.adminOpsFinance.name',
        identityKey: 'orgUnits.blueprints.generalOwner.nodes.adminOpsFinance.identity',
        sortOrder: 20,
        recommendedSpawnMain: true,
      }),
      Object.freeze({
        refId: 'tools_automation',
        parentRefId: 'hq',
        kind: ORG_UNIT_KINDS.DEPARTMENT,
        nameKey: 'orgUnits.blueprints.generalOwner.nodes.toolsAutomation.name',
        identityKey: 'orgUnits.blueprints.generalOwner.nodes.toolsAutomation.identity',
        sortOrder: 30,
        recommendedSpawnMain: false,
      }),
    ]),
  }),
  Object.freeze({
    id: ORG_INIT_BLUEPRINT_IDS.FLAT_DEPARTMENTS,
    titleKey: 'orgUnits.blueprints.flatDepartments.title',
    descriptionKey: 'orgUnits.blueprints.flatDepartments.description',
    audience: 'engineering',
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
    audience: 'engineering',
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
    audience: 'engineering',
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
    audience: 'custom',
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
  if (blueprint.workbenchRefIds) {
    for (const refId of blueprint.workbenchRefIds) {
      if (!byRef.has(refId)) return { ok: false, reason: 'missing_workbench_ref' };
    }
  }
  return { ok: true };
}
