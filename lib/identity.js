/**
 * Shared project identity and legacy names.
 *
 * Active identifiers all use PROJECT_NAME. Legacy names are kept only so an
 * existing installation can be migrated without losing accounts, QQ mappings,
 * DSH sessions or workspace registrations.
 */
export const PROJECT_NAME = 'dsh-QQntFishbowl'
export const LEGACY_PROJECT_NAMES = ['fishbowl', 'qq-bot']

export const API_PREFIX = `/${PROJECT_NAME}-api`
export const HEADER_GUARD = `x-${PROJECT_NAME}`
/** Older clients may still send one of these headers during the rename transition. */
export const LEGACY_HEADER_GUARDS = ['x-fishbowl', 'x-qq-bot']

export const DATA_DIR_NAME = PROJECT_NAME
export const LEGACY_DATA_DIR_NAMES = ['fishbowl', 'qq-bot']
export const WORKSPACE_TITLE = `${PROJECT_NAME} · QQ 聊天`
export const LEGACY_WORKSPACE_TITLES = ['鱼缸 · QQ 聊天']

export const SESSION_PREFIX = PROJECT_NAME
export const LEGACY_SESSION_PREFIX = 'qq-'
export const SESSION_ID_PREFIX = `${PROJECT_NAME}-`
export const LEGACY_SESSION_ID_PREFIX = 'qq-'

export const PERSONA_SECTION_NAME = `${PROJECT_NAME}-persona`
export const TOOL_PREFIX = `${PROJECT_NAME}_`
/** DSH slash-command ids must be lowercase; the session project name is not. */
export const COMMAND_ID = PROJECT_NAME.toLowerCase()
export const COMMAND_NAME = `/${COMMAND_ID}`
export const DRIVER_LOCK_NAME = `${PROJECT_NAME}-driver.lock`
