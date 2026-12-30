import { REMOTE_DESKTOP_CHAT_CITATION_PATTERN } from './remote-desktop-reference.js';

/**
 * Canonical model-facing contracts for file, Cloud Doc, and Remote Desktop outputs.
 *
 * Keep these compact: they are delivered in the stable transport system
 * context and referenced by supervision preambles. Prompt builders must import
 * these renderers instead of restating any part of the rules.
 */
export const FILE_OUTPUT_CONTRACT_ID = 'file_output_v1' as const;
export const CLOUD_DOC_OUTPUT_CONTRACT_ID = 'cloud_doc_output_v1' as const;
export const REMOTE_DESKTOP_OUTPUT_CONTRACT_ID = 'remote_desktop_output_v1' as const;

export const FILE_OUTPUT_CONTRACT = Object.freeze({
  contractId: FILE_OUTPUT_CONTRACT_ID,
  v: 1,
  scope: 'local_files_only_never_cloud_docs',
  files: 'produced_or_referenced',
  messages: 'every_user_visible_text_including_heads_up_status_updates_and_parentheticals',
  multipleFiles: 'link_each_file_with_its_own_absolute_path',
  genericMentionWithoutPath: 'describe_in_plain_words_without_filename_or_extension',
  markdown: '[display name](/absolute/full/path)',
  absoluteTarget: 'required',
  visible: 'name_only',
  rawPath: 'do_not_print_separately',
  angleDestination: '<...> for space/parentheses',
  repoRelative: 'resolve_against_workspace_if_only_known',
  turns: 'required_in_turn_1_turn_2_and_all_later_replies',
  repeatedMentions: 'full_markdown_link_with_absolute_path_on_every_occurrence',
  forbidden: [
    'bare_filename',
    'backtick_filename_only',
    'relative_path',
    'unlinked_filename',
    'missing_absolute_path',
    'parenthetical_filename',
    'shorthand_filename_with_extension',
  ],
  cloudDocs: `use_${CLOUD_DOC_OUTPUT_CONTRACT_ID}`,
} as const);

/**
 * Plain-text mandatory rule paired with `buildFileOutputContract()`.
 * Intentionally free of backticks, `$` variables, and the `file_output_v1` id token
 * so it is safe to embed in shell/TOML prompts and keeps contract-id counts exact.
 */
export const FILE_OUTPUT_MANDATORY_RULE =
  'MANDATORY: In every user-visible text (including 1-line heads-up, status updates, parenthetical notes, summaries, and later turns), every mention of any created, edited, sent, or referenced local file, image, video, doc, or report MUST be a full-absolute-path Markdown link [display name](/absolute/full/path) (wrap spaces/parentheses in <...>; resolve relative paths against the workspace). NEVER emit a bare filename, relative path, unlinked filename, parenthetical shorthand, or inline-code filename/path with an extension--IM.codes auto-parses them as preview cards and shows preview unavailable without the full absolute path. For multiple concrete files, link each file separately with its own full absolute path; when speaking generically about a slot/type without linking a concrete file, describe it in plain words with no filename or extension. Cloud Docs still strictly use [CloudDoc: <name> | id=<docId>].';

export const CLOUD_DOC_OUTPUT_CONTRACT = Object.freeze({
  contractId: CLOUD_DOC_OUTPUT_CONTRACT_ID,
  v: 1,
  scope: 'cloud_docs_cdoc_ids_every_turn_every_mention',
  token: '[CloudDoc: <name> | id=<docId>]',
  when: 'create|read|list|edit|rename|builder|convert|upload|share|any_mention',
  turns: 'required_in_turn_1_turn_2_and_all_later_replies',
  repeatedMentions: 'full_token_on_every_occurrence_never_drop_id',
  afterRename: 'use_latest_name_and_keep_same_id',
  forbidden: [
    'bare_filename',
    'backtick_filename_only',
    'split_name_then_id_parens',
    'local_markdown_path_link',
  ],
} as const);

export const REMOTE_DESKTOP_OUTPUT_CONTRACT = Object.freeze({
  contractId: REMOTE_DESKTOP_OUTPUT_CONTRACT_ID,
  v: 1,
  scope: 'remote_desktop_hosts_and_node_ids',
  token: REMOTE_DESKTOP_CHAT_CITATION_PATTERN,
  idSource: 'nodeId_or_serverId',
  when: 'mention_remote_desktop_or_machine_id',
} as const);

export function buildFileOutputContract(): string {
  return JSON.stringify(FILE_OUTPUT_CONTRACT);
}

/**
 * Quote-free, single-line rendering of `FILE_OUTPUT_CONTRACT` for unparsed Windows
 * `.cmd`/`.bat` wrappers (`cmd.exe /d /s /c` + `%*`). Avoids `"`, `'`, `%`, `!`, `\`,
 * `^`, and CR/LF so `cmd.exe` never breaks quote mode on JSON quotes during double parsing
 * while keeping every field derived from `FILE_OUTPUT_CONTRACT`.
 */
export function buildCmdSafeFileOutputContract(): string {
  return Object.entries(FILE_OUTPUT_CONTRACT)
    .map(([key, value]) => `${key}=${Array.isArray(value) ? value.join('|') : String(value)}`)
    .join('; ');
}

export function buildCloudDocOutputContract(): string {
  return JSON.stringify(CLOUD_DOC_OUTPUT_CONTRACT);
}

export function buildRemoteDesktopOutputContract(): string {
  return JSON.stringify(REMOTE_DESKTOP_OUTPUT_CONTRACT);
}
