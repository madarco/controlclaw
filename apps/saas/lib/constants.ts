export const WORK_DIR = `/project/workspace/main`;
export const MODIFICATIONS_TAG_NAME = "controlclaw_file_modifications";
export const OPEN_BINARY_FILE_SIZE_LIMIT = 1024 * 1024 * 2; // 2MB
export const OPEN_BINARY_SUPPORTED_EXTENSIONS = ["png", "jpg", "jpeg", "gif", "svg", "ico", "webp"];
export const SANDBOX_SESSION_NAME = "controlclaw";
export const SANDBOX_HIBERNATION_TIMEOUT = 60;

export const SANDBOX_PREVIEW_TOKEN_EXPIRATION = 60 * 60 * 1000; // 1 hour in milliseconds

export const DEV_PORT = 9292;
export const PROXY_PORT = 10092;

/**
 * When true, non-agency members will only see Workspace mode
 * (the Request/Workspace tabs will be hidden and mode locked to "workspace")
 */
export const FORCE_WORKSPACE_ONLY_FOR_NON_AGENCY = true;
