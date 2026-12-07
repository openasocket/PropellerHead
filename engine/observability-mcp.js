'use strict';

// Read-only observability MCP connector recipes (Sentry, OTel, Loki),
// INV-16 env-var-only & enclave fail-closed validation, untrusted payload
// fencing (<untrusted_external_human_data>), and T_0 -> divergence -> symptom
// timeline hint extraction for /propellerhead-postmortem.

const path = require('path');

const {
  assertNoAncestorSymlinks,
  assertNotSymlinkIfExists,
  readRegularFileBounded,
  parseJsonPlainObject,
} = require('../lib/fs-safe');
const {
  ALLOWED_FAILURE_CLASSES,
  stripInvisibleChars,
  normalizeUnicode,
  decodeBase64Text,
  buildInspectionViews,
  findSensitiveMatch,
  sanitizeText,
  SENSITIVE_TEXT,
} = require('../hooks/decomp');
const { findSecret } = require('../hooks/guard');
const {
  MAX_OUTPUT_BYTES,
  neutralizeControlTags,
  censorSensitiveText,
  stableSortKeys,
  compactPayload,
  writeOverflowArtifact,
} = require('./compact');

const SCHEMA_VERSION = 'propellerhead.observability-mcp.v1';
const TOOL_ID = 'propellerhead-observability-mcp';
const DEFAULT_MAX_EVIDENCE_BYTES = 8192;
const HARD_MAX_RESPONSE_BYTES = 16384;
const MAX_INPUT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_JSON_DEPTH = 16;
const FENCE_TAG_NAME = 'untrusted_external_human_data';

const SOURCE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const ENV_VAR_NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ENV_PLACEHOLDER_TOKEN_RE = /^\$\{([A-Z][A-Z0-9_]{1,63})\}$/;
const ENV_PLACEHOLDER_SPAN_RE = /\$\{([A-Z][A-Z0-9_]{1,63})\}/g;
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

// ANSI / VT100 / C1 control sequences
const ANSI_CSI_RE = /\x1B\[[0-?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE = /\x1B\][^\x07\x1B]*(?:\x07|\x1B\\)/g;
const ANSI_STR_RE = /\x1B[PX^_][^\x1B]*(?:\x1B\\|\x07)/g;
const ANSI_ESC2_RE = /\x1B[@-Z\\-_]/g;
const ANSI_C1_RE = /\x9B[0-?]*[ -/]*[@-~]/g;
const BIDI_CHAR_RE = /[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g;
const DISALLOWED_CTRL_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g;

const CONFUSABLE_BRACKET_RE = /[\uFF1C\u2329\u27E8\uFE64\uFF1E\u232A\u27E9\uFE65\uFF3B\uFF3D]/g;
const CONFUSABLE_BRACKET_MAP = Object.freeze({
  '\uFF1C': '<',
  '\u2329': '<',
  '\u27E8': '<',
  '\uFE64': '<',
  '\uFF1E': '>',
  '\u232A': '>',
  '\u27E9': '>',
  '\uFE65': '>',
  '\uFF3B': '[',
  '\uFF3D': ']',
});
const CONFUSABLE_SLASH_RE = /[\u2215\u2044\u29F8\uFF0F]/g;
const CONFUSABLE_HYPHEN_RE = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;
const CONFUSABLE_UNDERSCORE_RE = /\uFF3F/g;
const FULLWIDTH_ASCII_RE = /[\uFF01-\uFF5E]/g;

const WIRE_PERSONA_PREFIXES =
  'CREW|HEADHONCHO|RAINMAKER|PROPELLERHEAD|NECKBEARD|HIPSTER|EDGELORD|INFRASMITH|STORYTELLER|CLOUTCHASER|USERCHAMP|REDLINE|MEASUREUP|DEALMAKER|HYPEBEAST|GATEKEEPER|BEANCOUNTER|TINFOILHAT|GASLIGHTER|NITPICKER|SHIPWRECKER';
const UNTRUSTED_FENCE_PREFIX_RE =
  /<\s*\/?\s*(?:untrusted_external_human_data|untrusted_event_data|untrusted_cross_effort_data)\b[^>]*>?/gi;
const WIRE_TAG_CLOSED_RE = new RegExp(
  `\\[(${WIRE_PERSONA_PREFIXES})-([A-Z0-9_-][^\\r\\n\\[\\]]{0,512})\\]`,
  'gi'
);
const WIRE_TAG_UNCLOSED_RE = new RegExp(
  `\\[(${WIRE_PERSONA_PREFIXES})-([A-Z0-9_-][^\\r\\n\\[\\]]{0,512})`,
  'gi'
);

const PROVIDER_SECRET_PATTERNS = Object.freeze([
  ['private key block', /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----[\s\S]{0,16384}?-----END (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----/g],
  ['private key header', /-----BEGIN (?:[A-Z0-9 ]{1,32} )?PRIVATE KEY(?: BLOCK)?-----/g],
  ['Sentry token', /\bsntr(?:ys|yu|yc)_[A-Za-z0-9_=-]{16,}\b/g],
  ['Grafana/Loki token', /\b(?:glsa|glc)_[A-Za-z0-9_=-]{16,}\b/g],
  ['Grafana legacy API key', /\beyJrIjoi[A-Za-z0-9+/=_-]{16,}\b/g],
  ['JWT token', /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g],
  ['Stripe live key', /\b(?:sk|rk|pk)_live_[0-9A-Za-z]{20,}\b/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Anthropic API key', /\bsk-ant-[A-Za-z0-9_-]{20,}\b/g],
  ['OpenAI API key', /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9_-]{0,64}T3BlbkFJ[A-Za-z0-9_-]+)\b/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{20,}\b/g],
]);

const AUTH_HEADER_LITERAL_RE =
  /\b(Authorization|X-Api-Key|Api-Key|X-Auth-Token|X-Sentry-Auth|Cookie)\b\s*[:=]\s*((?:\$\{[^}{$\r\n]{1,128}\}|[^\r\n;"'}$])+)/gi;
const BEARER_OR_BASIC_LITERAL_RE =
  /\b(Bearer|Basic|Token)\s+((?:\$\{[^}{$\s]{1,128}\}|[^\s"'`,;\[\]{}$])+)/gi;
const URL_USERINFO_RE = /(https?:\/\/)([^@/\s]+)@/gi;
const URL_QUERY_SECRET_RE =
  /([?&](?:token|api_key|apikey|access_token|auth_token|secret|password|passwd|auth)=)([^&\s#"'`]+)/gi;
const GENERIC_ASSIGN_SECRET_RE =
  /\b(password|passwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|private[_-]?key|client[_-]?secret|signing[_-]?secret)\b(\s*[:=]\s*)(["'`]?)([^"'`\s,;}\]]{8,})\3/gi;
const LOCAL_HOME_PATH_RE =
  /(?:(?<![A-Za-z0-9_.-])(?:\/(?:Users|home|private|var\/folders|Volumes|root)\/[^\s"'<>]+|~\/[^\s"'<>]+)|(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'<>]+)/g;

const SECRET_FIELD_KEY_RE =
  /^(?!auth[_-]?policy$)(?:.*(?:token|secret|passwd|password|apikey|api[_-]?key|bearer|credentials?|cookie|dsn|private[_-]?key)|auth|auth[_-]?(?:key|header|val|value))$/i;
const SECRET_ENV_KEY_RE = /(?:TOKEN|SECRET|KEY|PASS|AUTH|COOKIE|CREDENTIAL|HEADER|DSN)/i;
const SECRET_HEADER_KEY_RE =
  /(?:auth|token|secret|key|pass|cookie|credential|dsn)/i;
const SECRET_CLI_FLAG_RE =
  /^--?(?:token|t|api-key|apikey|auth|auth-token|password|passwd|dsn|cookie|header|H)$/i;
const SECRET_CLI_FLAG_PREFIX_RE =
  /^--?(?:token|api-key|apikey|auth|auth-token|password|passwd|dsn|cookie|header)=(.+)$/i;

const MUTATING_TOOL_VERBS = new Set([
  'write',
  'create',
  'update',
  'delete',
  'del',
  'remove',
  'rm',
  'drop',
  'truncate',
  'purge',
  'destroy',
  'put',
  'post',
  'patch',
  'mutate',
  'mutation',
  'set',
  'edit',
  'modify',
  'insert',
  'upsert',
  'append',
  'push',
  'publish',
  'send',
  'exec',
  'execute',
  'run',
  'eval',
  'shell',
  'bash',
  'cmd',
  'resolve',
  'unresolve',
  'ignore',
  'assign',
  'unassign',
  'mute',
  'unmute',
  'merge',
  'close',
  'reopen',
  'archive',
  'silence',
  'ack',
  'acknowledge',
  'trigger',
  'fire',
  'reset',
  'revoke',
  'rotate',
  'grant',
  'admin',
  'sudo',
  'import',
  'upload',
  'ingest',
  'alert',
  'notify',
  'comment',
  'tag',
  'untag',
  'link',
  'unlink',
  'overwrite',
  'alter',
  'wipe',
  'disable',
  'enable',
  'restart',
  'reboot',
  'stop',
  'start',
  'kill',
  'inject',
  'save',
  'add',
  'clear',
  'flush',
  'deploy',
  'cancel',
  'rollback',
  'remediate',
]);

const READONLY_TOOL_VERBS = new Set([
  'get',
  'list',
  'search',
  'query',
  'read',
  'fetch',
  'describe',
  'inspect',
  'show',
  'find',
  'count',
  'stats',
  'tail',
  'view',
  'lookup',
  'trace',
  'health',
  'status',
  'check',
]);

const MUTATING_SCOPE_TOKENS = new Set([
  'write',
  'admin',
  'delete',
  'del',
  'mutate',
  'mutation',
  'ingest',
  'push',
  'manage',
  'owner',
  'create',
  'update',
  'put',
  'post',
  'patch',
  'exec',
  'execute',
  'billing',
  'members',
  'keys',
  'destroy',
  'purge',
  'modify',
  'revoke',
  'grant',
  'rotate',
  'readwrite',
  'all',
  'full',
  'overwrite',
  'alter',
  'disable',
  'enable',
  'deploy',
  'alert',
  'notify',
  'resolve',
  'silence',
]);

const ASCII_IDENTIFIER_RE = /^[A-Za-z0-9._:/-]+$/;
const NON_READONLY_VIOLATION_CODES = new Set([
  'NON_READONLY_MODE',
  'WILDCARD_TOOL_FORBIDDEN',
  'MUTATING_TOOL_DENIED',
  'NON_READONLY_TOOL_DENIED',
  'MISSING_TOOL_ALLOWLIST',
  'INVALID_TOOL_ALLOWLIST',
  'INVALID_TOOL_NAME',
  'MUTATING_SCOPE_DENIED',
  'INVALID_SCOPE_LIST',
  'INVALID_SCOPE',
  'MUTATING_METHOD_DENIED',
  'INVALID_HTTP_METHODS',
]);

const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const ALLOWED_CONNECTOR_MODES = new Set(['read-only']);

function deepFreeze(obj) {
  if (obj === null || typeof obj !== 'object') return obj;
  Object.freeze(obj);
  for (const key of Object.keys(obj)) {
    deepFreeze(obj[key]);
  }
  return obj;
}

const OBSERVABILITY_RECIPES = deepFreeze({
  sentry: {
    id: 'sentry',
    provider: 'sentry',
    mode: 'read-only',
    enclaveAllowed: false,
    authPolicy: 'INV-16:env-var-only',
    requiredEnvVars: ['SENTRY_AUTH_TOKEN'],
    optionalEnvVars: ['SENTRY_ORG', 'SENTRY_PROJECT', 'SENTRY_HOST'],
    readOnlyToolsAllowlist: [
      'list_issues',
      'get_issue',
      'get_issue_events',
      'get_event',
      'list_projects',
      'search_events',
      'get_trace',
      'get_release',
    ],
    requiredScopes: ['event:read', 'project:read', 'org:read'],
    allowedHttpMethods: ['GET'],
    maxResponseBytes: DEFAULT_MAX_EVIDENCE_BYTES,
    hardMaxResponseBytes: HARD_MAX_RESPONSE_BYTES,
    fenceTag: FENCE_TAG_NAME,
    description: 'Read-only Sentry issue, event, breadcrumb, and release query recipe for post-mortem evidence.',
  },
  otel: {
    id: 'otel',
    provider: 'opentelemetry',
    backends: ['tempo', 'jaeger'],
    mode: 'read-only',
    enclaveAllowed: false,
    authPolicy: 'INV-16:env-var-only',
    requiredEnvVars: ['OTEL_TRACE_ENDPOINT'],
    optionalEnvVars: ['OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_AUTH_TOKEN', 'OTEL_TENANT_ID'],
    readOnlyToolsAllowlist: [
      'get_trace',
      'search_traces',
      'get_span',
      'list_services',
      'list_operations',
      'query_traceql',
      'get_dependencies',
    ],
    requiredScopes: ['traces:read'],
    allowedHttpMethods: ['GET'],
    maxResponseBytes: DEFAULT_MAX_EVIDENCE_BYTES,
    hardMaxResponseBytes: HARD_MAX_RESPONSE_BYTES,
    fenceTag: FENCE_TAG_NAME,
    description: 'Read-only OpenTelemetry Tempo/Jaeger trace and span query recipe for root-cause timeline reconstruction.',
  },
  loki: {
    id: 'loki',
    provider: 'grafana-loki',
    mode: 'read-only',
    enclaveAllowed: false,
    authPolicy: 'INV-16:env-var-only',
    requiredEnvVars: ['LOKI_URL'],
    optionalEnvVars: ['LOKI_TOKEN', 'LOKI_ORG_ID', 'LOKI_USERNAME'],
    readOnlyToolsAllowlist: [
      'query_range',
      'query_logs',
      'list_labels',
      'get_label_values',
      'list_series',
      'get_log_stats',
    ],
    requiredScopes: ['logs:read'],
    allowedHttpMethods: ['GET'],
    maxResponseBytes: DEFAULT_MAX_EVIDENCE_BYTES,
    hardMaxResponseBytes: HARD_MAX_RESPONSE_BYTES,
    fenceTag: FENCE_TAG_NAME,
    description: 'Read-only Grafana Loki LogQL log-stream query recipe for pre-failure divergence evidence.',
  },
});

const RECIPE_IDS = Object.freeze(Object.keys(OBSERVABILITY_RECIPES));

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function listRecipes(options = {}) {
  const enclave = Boolean(options.enclave);
  const recipes = RECIPE_IDS.map((id) => {
    const r = OBSERVABILITY_RECIPES[id];
    return {
      id: r.id,
      provider: r.provider,
      ...(r.backends ? { backends: [...r.backends] } : {}),
      mode: r.mode,
      enclaveAllowed: r.enclaveAllowed,
      authPolicy: r.authPolicy,
      requiredEnvVars: [...r.requiredEnvVars],
      optionalEnvVars: [...r.optionalEnvVars],
      readOnlyToolsAllowlist: [...r.readOnlyToolsAllowlist],
      requiredScopes: [...r.requiredScopes],
      maxResponseBytes: r.maxResponseBytes,
      hardMaxResponseBytes: r.hardMaxResponseBytes,
      fenceTag: r.fenceTag,
      description: r.description,
    };
  });

  return {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    enclave,
    enclaveStatus: enclave ? 'blocked-read-only-metadata-only' : 'external-mcp-allowed-with-fencing',
    recipeCount: recipes.length,
    recipes,
  };
}

function getRecipe(id, options = {}) {
  const normalizedId = String(id || '').trim().toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(OBSERVABILITY_RECIPES, normalizedId)) {
    throw makeError(
      'UNKNOWN_RECIPE',
      `Unknown observability MCP recipe "${id}" (supported: ${RECIPE_IDS.join(', ')})`
    );
  }
  if (options.enclave === true) {
    throw makeError(
      'ENCLAVE_BLOCKED',
      `External observability MCP connector "${normalizedId}" is blocked when --enclave offline mode is active`
    );
  }
  return OBSERVABILITY_RECIPES[normalizedId];
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function tokenizeIdentifier(name) {
  return String(name || '')
    .replace(/(?<![A-Z])([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

function isEnvVarPlaceholderOnly(rawVal) {
  if (typeof rawVal !== 'string') return false;
  const trimmed = rawVal.trim();
  if (!trimmed) return false;
  // Reject any ${...} span that is not a strict ${UPPER_ENV_VAR} token (blocks ${TOKEN:-x}, ${TOKEN-x}, etc.)
  let pos = 0;
  while (pos < trimmed.length) {
    const start = trimmed.indexOf('${', pos);
    if (start === -1) break;
    const close = trimmed.indexOf('}', start + 2);
    if (close === -1) return false;
    const nested = trimmed.indexOf('${', start + 2);
    if (nested !== -1 && nested < close) return false;
    if (!ENV_PLACEHOLDER_TOKEN_RE.test(trimmed.slice(start, close + 1))) {
      return false;
    }
    pos = close + 1;
  }

  const withoutScheme = trimmed.replace(/^(?:Bearer|Basic|Token|ApiKey|DSN)\s+/i, '').trim();
  if (ENV_PLACEHOLDER_TOKEN_RE.test(withoutScheme)) return true;

  // Allow compound strings composed strictly of ${ENV_VAR} references and safe separators
  ENV_PLACEHOLDER_SPAN_RE.lastIndex = 0;
  const hasPlaceholder = ENV_PLACEHOLDER_SPAN_RE.test(withoutScheme);
  ENV_PLACEHOLDER_SPAN_RE.lastIndex = 0;
  if (!hasPlaceholder) return false;
  const residual = withoutScheme.replace(ENV_PLACEHOLDER_SPAN_RE, '').replace(/[:/@.,_-]/g, '');
  return residual.length === 0;
}

function detectEmbeddedSecretReason(strVal) {
  const s = String(strVal || '');
  if (!s.trim()) return null;

  const guardHit = findSecret(s, 'full');
  if (guardHit) {
    return `detected ${guardHit.kind}`;
  }

  const views = buildInspectionViews(s);
  for (const v of views) {
    for (const [label, re] of PROVIDER_SECRET_PATTERNS) {
      re.lastIndex = 0;
      const m = re.exec(v.text);
      re.lastIndex = 0;
      if (m) {
        return `detected ${label} (${v.view})`;
      }
    }
    AUTH_HEADER_LITERAL_RE.lastIndex = 0;
    let hdrMatch;
    while ((hdrMatch = AUTH_HEADER_LITERAL_RE.exec(v.text)) !== null) {
      const val = hdrMatch[2].trim();
      if (!isEnvVarPlaceholderOnly(val) && !/^\[redacted-secret\]$/i.test(val)) {
        AUTH_HEADER_LITERAL_RE.lastIndex = 0;
        return `detected literal ${hdrMatch[1]} header credential (${v.view})`;
      }
    }
    AUTH_HEADER_LITERAL_RE.lastIndex = 0;

    BEARER_OR_BASIC_LITERAL_RE.lastIndex = 0;
    let authMatch;
    while ((authMatch = BEARER_OR_BASIC_LITERAL_RE.exec(v.text)) !== null) {
      if (authMatch[2].length >= 8 && !isEnvVarPlaceholderOnly(authMatch[2]) && !/^\[redacted-secret\]$/i.test(authMatch[2])) {
        BEARER_OR_BASIC_LITERAL_RE.lastIndex = 0;
        return `detected literal ${authMatch[1]} credential (${v.view})`;
      }
    }
    BEARER_OR_BASIC_LITERAL_RE.lastIndex = 0;

    URL_USERINFO_RE.lastIndex = 0;
    let userInfoMatch;
    while ((userInfoMatch = URL_USERINFO_RE.exec(v.text)) !== null) {
      const userinfo = userInfoMatch[2];
      if (/^\[redacted-secret\]$/i.test(userinfo)) continue;
      const colonIdx = userinfo.indexOf(':');
      if (colonIdx !== -1) {
        const userPart = userinfo.slice(0, colonIdx);
        const passPart = userinfo.slice(colonIdx + 1);
        if ((userPart && !isEnvVarPlaceholderOnly(userPart)) || (passPart && !isEnvVarPlaceholderOnly(passPart))) {
          URL_USERINFO_RE.lastIndex = 0;
          return `detected embedded URL credentials (${v.view})`;
        }
      }
    }
    URL_USERINFO_RE.lastIndex = 0;

    URL_QUERY_SECRET_RE.lastIndex = 0;
    let queryMatch;
    while ((queryMatch = URL_QUERY_SECRET_RE.exec(v.text)) !== null) {
      const qVal = queryMatch[2];
      if (!isEnvVarPlaceholderOnly(qVal) && !/^\[redacted-secret\]$/i.test(qVal)) {
        URL_QUERY_SECRET_RE.lastIndex = 0;
        return `detected embedded URL query credential (${v.view})`;
      }
    }
    URL_QUERY_SECRET_RE.lastIndex = 0;

    GENERIC_ASSIGN_SECRET_RE.lastIndex = 0;
    let assignMatch;
    while ((assignMatch = GENERIC_ASSIGN_SECRET_RE.exec(v.text)) !== null) {
      const val = assignMatch[4];
      if (
        !isEnvVarPlaceholderOnly(val) &&
        !/^(?:example|dummy|placeholder|redacted(?:-secret)?|\[redacted-secret\]|xxxx|\*\*\*\*|fake)$/i.test(val)
      ) {
        GENERIC_ASSIGN_SECRET_RE.lastIndex = 0;
        return `detected literal ${assignMatch[1]} assignment (${v.view})`;
      }
    }
    GENERIC_ASSIGN_SECRET_RE.lastIndex = 0;
  }
  return null;
}

function detectLocalPathInConfig(strVal) {
  const views = buildInspectionViews(String(strVal || ''));
  for (const v of views) {
    LOCAL_HOME_PATH_RE.lastIndex = 0;
    const hit = LOCAL_HOME_PATH_RE.test(v.text);
    LOCAL_HOME_PATH_RE.lastIndex = 0;
    if (hit) return true;
  }
  return false;
}

function validateSingleConnector(config, options = {}, fieldPrefix = '') {
  const violations = [];
  const pushViolation = (code, field, message) => {
    const fullField = fieldPrefix ? (field ? `${fieldPrefix}.${field}` : fieldPrefix) : field;
    violations.push({ code, field: fullField || 'config', message });
  };

  if (!isPlainObject(config)) {
    pushViolation('INVALID_CONFIG', '', 'Connector config must be a plain JSON object');
    return {
      connectorId: null,
      checkedToolsCount: 0,
      checkedScopesCount: 0,
      violations,
    };
  }

  const connectorId = typeof config.id === 'string' && config.id.trim()
    ? config.id.trim().toLowerCase()
    : (typeof options.recipeId === 'string' && options.recipeId.trim()
        ? options.recipeId.trim().toLowerCase()
        : (typeof config.provider === 'string' && config.provider.trim()
            ? config.provider.trim().toLowerCase()
            : null));

  const recipe = connectorId && Object.prototype.hasOwnProperty.call(OBSERVABILITY_RECIPES, connectorId)
    ? OBSERVABILITY_RECIPES[connectorId]
    : null;
  const recipeAllowlist = recipe ? new Set(recipe.readOnlyToolsAllowlist.map((t) => t.toLowerCase())) : null;

  if (Boolean(options.enclave) || config.enclave === true) {
    pushViolation(
      'ENCLAVE_BLOCKED',
      'enclave',
      'External observability MCP connectors are strictly blocked when --enclave offline mode is active'
    );
  } else if (config.enclave !== undefined && typeof config.enclave !== 'boolean') {
    pushViolation('INVALID_ENCLAVE_FLAG', 'enclave', 'enclave must be a boolean');
  }
  if (config.enclaveAllowed !== undefined && config.enclaveAllowed !== false) {
    pushViolation(
      'ENCLAVE_OVERRIDE_FORBIDDEN',
      'enclaveAllowed',
      'Observability MCP connectors must keep enclaveAllowed: false'
    );
  }

  if (config.mode !== undefined && !ALLOWED_CONNECTOR_MODES.has(String(config.mode).trim().toLowerCase())) {
    pushViolation(
      'NON_READONLY_MODE',
      'mode',
      `Connector mode "${config.mode}" rejected; only "read-only" is allowed`
    );
  }
  if (config.readOnly === false || config.readonly === false) {
    pushViolation('NON_READONLY_MODE', 'readOnly', 'Connector must not set readOnly to false');
  }

  if (config.maxResponseBytes !== undefined) {
    if (
      typeof config.maxResponseBytes !== 'number' ||
      !Number.isInteger(config.maxResponseBytes) ||
      config.maxResponseBytes < 256
    ) {
      pushViolation(
        'INVALID_MAX_RESPONSE_BYTES',
        'maxResponseBytes',
        'maxResponseBytes must be an integer >= 256'
      );
    } else if (config.maxResponseBytes > HARD_MAX_RESPONSE_BYTES) {
      pushViolation(
        'RESPONSE_BUDGET_EXCEEDED',
        'maxResponseBytes',
        `maxResponseBytes (${config.maxResponseBytes}) exceeds ${HARD_MAX_RESPONSE_BYTES} byte hard ceiling`
      );
    }
  }

  // Validate requiredEnvVars / optionalEnvVars (INV-16 names only)
  for (const envField of ['requiredEnvVars', 'optionalEnvVars']) {
    if (config[envField] === undefined) continue;
    if (!Array.isArray(config[envField])) {
      pushViolation('INV16_INVALID_ENV_VAR_LIST', envField, `${envField} must be an array of env var names`);
      continue;
    }
    for (let idx = 0; idx < config[envField].length; idx += 1) {
      const name = config[envField][idx];
      if (typeof name !== 'string' || !ENV_VAR_NAME_RE.test(name)) {
        pushViolation(
          'INV16_INVALID_ENV_VAR_NAME',
          `${envField}[${idx}]`,
          `${envField} entries must be uppercase POSIX env var names only (no literal values)`
        );
      }
    }
  }

  const validateHeaderArgument = (rawHdr, fieldPath) => {
    const colonIdx = rawHdr.indexOf(':');
    const hdrName = colonIdx >= 0 ? rawHdr.slice(0, colonIdx).trim() : '';
    const hdrVal = colonIdx >= 0 ? rawHdr.slice(colonIdx + 1).trim() : rawHdr.trim();
    if ((!hdrName && !isEnvVarPlaceholderOnly(hdrVal)) || (SECRET_HEADER_KEY_RE.test(hdrName) && !isEnvVarPlaceholderOnly(hdrVal))) {
      pushViolation(
        'INV16_EMBEDDED_SECRET',
        fieldPath,
        'CLI header credential must use ${ENV_VAR} placeholder, never a literal'
      );
    }
  };

  // Recursive inspection for prototype pollution, secrets, headers, env maps, args, and local paths
  const inspectBudget = { nodes: 0, maxNodes: 50000 };
  const inspectSeen = new WeakSet();
  const inspectNode = (node, nodePath, depth, context = {}) => {
    if (depth > MAX_JSON_DEPTH) {
      pushViolation('CONFIG_DEPTH_EXCEEDED', nodePath, `Config nesting exceeds depth ${MAX_JSON_DEPTH}`);
      return;
    }
    if (node === null || node === undefined) {
      if (context.requireEnvPlaceholder || context.isHeaderAuth) {
        pushViolation(
          'INV16_EMBEDDED_SECRET',
          nodePath,
          'Sensitive credential field must reference an env var placeholder like ${ENV_VAR}'
        );
      }
      return;
    }
    if (typeof node === 'object') {
      if (inspectSeen.has(node)) return;
      if (inspectBudget.nodes >= inspectBudget.maxNodes) {
        pushViolation('CONFIG_DEPTH_EXCEEDED', nodePath, `Config node count exceeds ${inspectBudget.maxNodes}`);
        return;
      }
      inspectBudget.nodes += 1;
    }
    if (typeof node !== 'string' && (context.requireEnvPlaceholder || context.isHeaderAuth)) {
      pushViolation(
        'INV16_EMBEDDED_SECRET',
        nodePath,
        'Sensitive credential field must be a string referencing ${ENV_VAR}, never a non-string literal or wrapper'
      );
      if (typeof node !== 'object') return;
    }
    if (typeof node === 'string') {
      const secretReason = detectEmbeddedSecretReason(node);
      if (secretReason) {
        pushViolation(
          'INV16_EMBEDDED_SECRET',
          nodePath,
          `Embedded secret rejected by INV-16 (${secretReason}); use env var references only`
        );
      } else if (context.requireEnvPlaceholder && !isEnvVarPlaceholderOnly(node)) {
        pushViolation(
          'INV16_EMBEDDED_SECRET',
          nodePath,
          'Sensitive credential field must reference an env var placeholder like ${ENV_VAR}, never a literal'
        );
      } else if (context.isHeaderAuth && !isEnvVarPlaceholderOnly(node)) {
        pushViolation(
          'INV16_EMBEDDED_SECRET',
          nodePath,
          'Authorization/credential header must reference ${ENV_VAR}, never a literal'
        );
      }
      if (detectLocalPathInConfig(node)) {
        pushViolation(
          'LOCAL_PATH_FORBIDDEN',
          nodePath,
          'Hardcoded local home directory paths are forbidden in connector configs'
        );
      }
      return;
    }
    if (!node || typeof node !== 'object') {
      return;
    }
    inspectSeen.add(node);
    try {
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i += 1) {
          if (inspectBudget.nodes >= inspectBudget.maxNodes) break;
          const item = node[i];
          if (context.isArgs && typeof item === 'string') {
            const prefixMatch = SECRET_CLI_FLAG_PREFIX_RE.exec(item);
            if (prefixMatch) {
              const val = prefixMatch[1];
              if (/^--?header=/i.test(item)) {
                validateHeaderArgument(val, `${nodePath}[${i}]`);
              } else if (!isEnvVarPlaceholderOnly(val)) {
                pushViolation(
                  'INV16_EMBEDDED_SECRET',
                  `${nodePath}[${i}]`,
                  'CLI credential argument must use ${ENV_VAR} placeholder, never a literal'
                );
              }
            } else if (/^-t(.+)$/.test(item)) {
              const val = item.slice(2);
              if (!isEnvVarPlaceholderOnly(val)) {
                pushViolation(
                  'INV16_EMBEDDED_SECRET',
                  `${nodePath}[${i}]`,
                  'CLI -t credential argument must use ${ENV_VAR} placeholder, never a literal'
                );
              }
            } else if (/^-H(.+)$/.test(item)) {
              validateHeaderArgument(item.slice(2), `${nodePath}[${i}]`);
            }
            if (SECRET_CLI_FLAG_RE.test(item) && i + 1 < node.length) {
              const nextVal = node[i + 1];
              const isHeaderFlag = /^--?header$|^-H$/i.test(item);
              if (typeof nextVal !== 'string') {
                pushViolation(
                  'INV16_EMBEDDED_SECRET',
                  `${nodePath}[${i + 1}]`,
                  'CLI credential argument must be a string referencing ${ENV_VAR}'
                );
              } else if (isHeaderFlag) {
                validateHeaderArgument(nextVal, `${nodePath}[${i + 1}]`);
              } else if (!isEnvVarPlaceholderOnly(nextVal)) {
                pushViolation(
                  'INV16_EMBEDDED_SECRET',
                  `${nodePath}[${i + 1}]`,
                  'CLI credential argument must use ${ENV_VAR} placeholder, never a literal'
                );
              }
            }
          }
          inspectNode(item, `${nodePath}[${i}]`, depth + 1, { isArgs: false });
        }
        return;
      }
      if (typeof node === 'object') {
        for (const key of Object.keys(node)) {
          if (inspectBudget.nodes >= inspectBudget.maxNodes) break;
          if (DANGEROUS_KEYS.has(key)) {
            pushViolation(
              'PROTOTYPE_POLLUTION_REJECTED',
              nodePath ? `${nodePath}.${key}` : key,
              `Dangerous key "${key}" is forbidden`
            );
            continue;
          }
          const childPath = nodePath ? `${nodePath}.${key}` : key;
          const val = node[key];
        const lowerKey = key.toLowerCase();
        const isEnvBlock = lowerKey === 'env';
        const isHeadersBlock = lowerKey === 'headers';
        const isArgsBlock = lowerKey === 'args';
        const childContext = {
          isArgs: isArgsBlock,
          requireEnvPlaceholder:
            SECRET_FIELD_KEY_RE.test(key) ||
            (context.inEnvBlock && SECRET_ENV_KEY_RE.test(key)),
          isHeaderAuth: context.inHeadersBlock && SECRET_HEADER_KEY_RE.test(key),
          inEnvBlock: isEnvBlock,
          inHeadersBlock: isHeadersBlock,
        };
        if (isEnvBlock && isPlainObject(val)) {
          for (const envKey of Object.keys(val)) {
            if (DANGEROUS_KEYS.has(envKey)) {
              pushViolation(
                'PROTOTYPE_POLLUTION_REJECTED',
                `${childPath}.${envKey}`,
                `Dangerous key "${envKey}" is forbidden`
              );
              continue;
            }
            if (!ENV_VAR_NAME_RE.test(envKey)) {
              pushViolation(
                'INV16_INVALID_ENV_VAR_NAME',
                `${childPath}.${envKey}`,
                `Invalid env var key "${envKey}"`
              );
            }
            inspectNode(val[envKey], `${childPath}.${envKey}`, depth + 2, {
              requireEnvPlaceholder: SECRET_ENV_KEY_RE.test(envKey),
            });
          }
          continue;
        }
        if (isHeadersBlock && isPlainObject(val)) {
          for (const hdrKey of Object.keys(val)) {
            if (DANGEROUS_KEYS.has(hdrKey)) {
              pushViolation(
                'PROTOTYPE_POLLUTION_REJECTED',
                `${childPath}.${hdrKey}`,
                `Dangerous key "${hdrKey}" is forbidden`
              );
              continue;
            }
            inspectNode(val[hdrKey], `${childPath}.${hdrKey}`, depth + 2, {
              isHeaderAuth: SECRET_HEADER_KEY_RE.test(hdrKey),
            });
          }
          continue;
        }
        inspectNode(val, childPath, depth + 1, childContext);
      }
    }
    } finally {
      inspectSeen.delete(node);
    }
  };

  inspectNode(config, '', 0, {});

  // Validate read-only tools allowlist
  const toolSources = [
    ['readOnlyToolsAllowlist', config.readOnlyToolsAllowlist],
    ['tools', config.tools],
    ['allowedTools', config.allowedTools],
  ];
  let sawAnyToolArray = false;
  let checkedToolsCount = 0;

  for (const [fieldName, toolList] of toolSources) {
    if (toolList === undefined) continue;
    sawAnyToolArray = true;
    if (!Array.isArray(toolList)) {
      pushViolation('INVALID_TOOL_ALLOWLIST', fieldName, `${fieldName} must be an array`);
      continue;
    }
    for (let i = 0; i < toolList.length; i += 1) {
      const rawTool = toolList[i];
      if (typeof rawTool !== 'string' || !rawTool.trim()) {
        pushViolation('INVALID_TOOL_NAME', `${fieldName}[${i}]`, 'Tool name must be a non-empty string');
        continue;
      }
      checkedToolsCount += 1;
      const toolName = rawTool.trim();
      const lowerTool = toolName.toLowerCase();
      if (lowerTool === '*' || lowerTool === '.*' || lowerTool === 'all' || lowerTool === 'any' || toolName.includes('*')) {
        pushViolation(
          'WILDCARD_TOOL_FORBIDDEN',
          `${fieldName}[${i}]`,
          `Wildcard tool "${toolName}" is forbidden; declare explicit read-only tools`
        );
        continue;
      }
      if (!ASCII_IDENTIFIER_RE.test(toolName)) {
        pushViolation(
          'INVALID_TOOL_NAME',
          `${fieldName}[${i}]`,
          `Tool name "${toolName}" contains disallowed non-ASCII or control characters`
        );
        continue;
      }
      const tokens = tokenizeIdentifier(toolName);
      const mutatingHit = tokens.find((tok) => MUTATING_TOOL_VERBS.has(tok));
      if (mutatingHit) {
        pushViolation(
          'MUTATING_TOOL_DENIED',
          `${fieldName}[${i}]`,
          `Mutating or privileged tool "${toolName}" (verb "${mutatingHit}") is denied in read-only observability MCP`
        );
        continue;
      }
      if (recipeAllowlist) {
        if (!recipeAllowlist.has(lowerTool)) {
          pushViolation(
            'NON_READONLY_TOOL_DENIED',
            `${fieldName}[${i}]`,
            `Tool "${toolName}" is not in the "${connectorId}" read-only recipe allowlist`
          );
        }
      } else if (!tokens.length || !READONLY_TOOL_VERBS.has(tokens[0])) {
        pushViolation(
          'NON_READONLY_TOOL_DENIED',
          `${fieldName}[${i}]`,
          `Tool "${toolName}" must begin with an explicit read-only verb`
        );
      }
    }
  }

  if (!sawAnyToolArray && !recipe && !options.skipMissingToolAllowlist) {
    pushViolation(
      'MISSING_TOOL_ALLOWLIST',
      'readOnlyToolsAllowlist',
      'Custom connector config must declare a non-empty readOnlyToolsAllowlist'
    );
  } else if (sawAnyToolArray && checkedToolsCount === 0) {
    pushViolation(
      'MISSING_TOOL_ALLOWLIST',
      'readOnlyToolsAllowlist',
      'readOnlyToolsAllowlist must contain at least one read-only tool'
    );
  }

  // Validate scopes / permissions
  let checkedScopesCount = 0;
  for (const scopeField of ['requiredScopes', 'scopes', 'permissions']) {
    if (config[scopeField] === undefined) continue;
    if (!Array.isArray(config[scopeField])) {
      pushViolation('INVALID_SCOPE_LIST', scopeField, `${scopeField} must be an array`);
      continue;
    }
    for (let i = 0; i < config[scopeField].length; i += 1) {
      const rawScope = config[scopeField][i];
      if (typeof rawScope !== 'string' || !rawScope.trim()) {
        pushViolation('INVALID_SCOPE', `${scopeField}[${i}]`, 'Scope must be a non-empty string');
        continue;
      }
      checkedScopesCount += 1;
      const scope = rawScope.trim();
      if (scope.includes('*')) {
        pushViolation('MUTATING_SCOPE_DENIED', `${scopeField}[${i}]`, `Wildcard scope "${scope}" is denied`);
        continue;
      }
      if (!ASCII_IDENTIFIER_RE.test(scope)) {
        pushViolation(
          'INVALID_SCOPE',
          `${scopeField}[${i}]`,
          `Scope "${scope}" contains disallowed non-ASCII or control characters`
        );
        continue;
      }
      const tokens = tokenizeIdentifier(scope);
      const mutatingScopeHit = tokens.find((tok) => MUTATING_SCOPE_TOKENS.has(tok));
      if (mutatingScopeHit) {
        pushViolation(
          'MUTATING_SCOPE_DENIED',
          `${scopeField}[${i}]`,
          `Mutating or privileged scope "${scope}" ("${mutatingScopeHit}") is denied`
        );
        continue;
      }
      if (!tokens.includes('read') && !tokens.includes('readonly') && !tokens.includes('view')) {
        pushViolation(
          'MUTATING_SCOPE_DENIED',
          `${scopeField}[${i}]`,
          `Scope "${scope}" must explicitly be read-only`
        );
      }
    }
  }

  // Validate HTTP methods if declared
  for (const methodField of ['allowedHttpMethods', 'httpMethods', 'methods']) {
    if (config[methodField] === undefined) continue;
    if (!Array.isArray(config[methodField])) {
      pushViolation('INVALID_HTTP_METHODS', methodField, `${methodField} must be an array`);
      continue;
    }
    for (let i = 0; i < config[methodField].length; i += 1) {
      const m = String(config[methodField][i] || '').trim().toUpperCase();
      if (!ALLOWED_HTTP_METHODS.has(m)) {
        pushViolation(
          'MUTATING_METHOD_DENIED',
          `${methodField}[${i}]`,
          `HTTP method "${m}" is denied; only GET/HEAD/OPTIONS are allowed`
        );
      }
    }
  }
  if (config.method !== undefined) {
    const m = String(config.method || '').trim().toUpperCase();
    if (!ALLOWED_HTTP_METHODS.has(m)) {
      pushViolation(
        'MUTATING_METHOD_DENIED',
        'method',
        `HTTP method "${m}" is denied; only GET/HEAD/OPTIONS are allowed`
      );
    }
  }

  return {
    connectorId,
    checkedToolsCount,
    checkedScopesCount,
    violations,
  };
}

function validateConnectorConfig(recipeOrConfig, options = {}) {
  const enclave = Boolean(options.enclave) || (isPlainObject(recipeOrConfig) && Boolean(recipeOrConfig.enclave));

  if (typeof recipeOrConfig === 'string') {
    const id = recipeOrConfig.trim().toLowerCase();
    if (!Object.prototype.hasOwnProperty.call(OBSERVABILITY_RECIPES, id)) {
      return {
        ok: false,
        valid: false,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        connectorId: id || null,
        enclave,
        enclaveAllowed: false,
        readOnly: false,
        inv16Compliant: false,
        checkedToolsCount: 0,
        checkedScopesCount: 0,
        violations: [
          {
            code: 'UNKNOWN_RECIPE',
            field: 'recipe',
            message: `Unknown observability MCP recipe "${recipeOrConfig}"`,
          },
        ],
      };
    }
    const recipeCopy = JSON.parse(JSON.stringify(OBSERVABILITY_RECIPES[id]));
    return validateConnectorConfig(recipeCopy, options);
  }

  if (!isPlainObject(recipeOrConfig)) {
    return {
      ok: false,
      valid: false,
      schema: SCHEMA_VERSION,
      toolId: TOOL_ID,
      connectorId: null,
      enclave,
      enclaveAllowed: false,
      readOnly: false,
      inv16Compliant: false,
      checkedToolsCount: 0,
      checkedScopesCount: 0,
      violations: [
        {
          code: 'INVALID_CONFIG',
          field: 'config',
          message: 'Connector config must be a recipe ID or plain JSON object',
        },
      ],
    };
  }

  // Support wrapper `{ mcpServers: { sentry: {...}, ... } }` as well as single connector objects
  if (isPlainObject(recipeOrConfig.mcpServers)) {
    const allViolations = [];
    let checkedToolsCount = 0;
    let checkedScopesCount = 0;
    const rootClone = {};
    for (const rootKey of Object.keys(recipeOrConfig)) {
      if (DANGEROUS_KEYS.has(rootKey)) {
        allViolations.push({
          code: 'PROTOTYPE_POLLUTION_REJECTED',
          field: rootKey,
          message: `Dangerous key "${rootKey}" is forbidden`,
        });
        continue;
      }
      if (rootKey !== 'mcpServers') {
        Object.defineProperty(rootClone, rootKey, {
          value: recipeOrConfig[rootKey],
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    if (Object.keys(rootClone).length > 0 || options.enclave) {
      const rootCheck = validateSingleConnector(
        rootClone,
        { ...options, skipMissingToolAllowlist: true },
        ''
      );
      checkedToolsCount += rootCheck.checkedToolsCount;
      checkedScopesCount += rootCheck.checkedScopesCount;
      allViolations.push(...rootCheck.violations);
    }

    const serverNames = Object.keys(recipeOrConfig.mcpServers);
    if (serverNames.length === 0) {
      allViolations.push({
        code: 'EMPTY_MCP_SERVERS',
        field: 'mcpServers',
        message: 'mcpServers object must define at least one connector',
      });
    }
    for (const key of serverNames) {
      if (DANGEROUS_KEYS.has(key)) {
        allViolations.push({
          code: 'PROTOTYPE_POLLUTION_REJECTED',
          field: `mcpServers.${key}`,
          message: `Dangerous key "${key}" is forbidden`,
        });
        continue;
      }
      const sub = validateSingleConnector(
        recipeOrConfig.mcpServers[key],
        { ...options, recipeId: options.recipeId || key },
        `mcpServers.${key}`
      );
      checkedToolsCount += sub.checkedToolsCount;
      checkedScopesCount += sub.checkedScopesCount;
      allViolations.push(...sub.violations);
    }
    const valid = allViolations.length === 0;
    return {
      ok: valid,
      valid,
      schema: SCHEMA_VERSION,
      toolId: TOOL_ID,
      connectorId: serverNames.join(',') || null,
      enclave,
      enclaveAllowed: false,
      readOnly: !allViolations.some((v) => NON_READONLY_VIOLATION_CODES.has(v.code)),
      inv16Compliant: !allViolations.some((v) => v.code.startsWith('INV16_')),
      checkedToolsCount,
      checkedScopesCount,
      violations: allViolations,
    };
  }

  const single = validateSingleConnector(recipeOrConfig, options, '');
  const valid = single.violations.length === 0;
  return {
    ok: valid,
    valid,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    connectorId: single.connectorId,
    enclave,
    enclaveAllowed: false,
    readOnly: !single.violations.some((v) => NON_READONLY_VIOLATION_CODES.has(v.code)),
    inv16Compliant: !single.violations.some((v) => v.code.startsWith('INV16_')),
    checkedToolsCount: single.checkedToolsCount,
    checkedScopesCount: single.checkedScopesCount,
    violations: single.violations,
  };
}

function scrubUntrustedSecrets(text, stats) {
  let out = String(text || '');

  for (const [, re] of PROVIDER_SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, () => {
      stats.secretsScrubbed += 1;
      return '[redacted-secret]';
    });
    re.lastIndex = 0;
  }

  AUTH_HEADER_LITERAL_RE.lastIndex = 0;
  out = out.replace(AUTH_HEADER_LITERAL_RE, (full, hdr, val) => {
    const trimmedVal = String(val || '').trim();
    if (isEnvVarPlaceholderOnly(trimmedVal) || /^\[redacted-secret\]$/i.test(trimmedVal)) {
      return full;
    }
    stats.secretsScrubbed += 1;
    return `${hdr}: [redacted-secret]`;
  });
  AUTH_HEADER_LITERAL_RE.lastIndex = 0;

  BEARER_OR_BASIC_LITERAL_RE.lastIndex = 0;
  out = out.replace(BEARER_OR_BASIC_LITERAL_RE, (full, scheme, val) => {
    if (val.length < 8 || isEnvVarPlaceholderOnly(val) || /^\[redacted-secret\]$/i.test(val)) {
      return full;
    }
    stats.secretsScrubbed += 1;
    return `${scheme} [redacted-secret]`;
  });
  BEARER_OR_BASIC_LITERAL_RE.lastIndex = 0;

  URL_USERINFO_RE.lastIndex = 0;
  out = out.replace(URL_USERINFO_RE, (full, proto, userinfo) => {
    if (/^\[redacted-secret\]$/i.test(userinfo)) return full;
    const colonIdx = userinfo.indexOf(':');
    if (colonIdx === -1) return full;
    const userPart = userinfo.slice(0, colonIdx);
    const passPart = userinfo.slice(colonIdx + 1);
    if ((!userPart || isEnvVarPlaceholderOnly(userPart)) && (!passPart || isEnvVarPlaceholderOnly(passPart))) {
      return full;
    }
    stats.secretsScrubbed += 1;
    return `${proto}[redacted-secret]@`;
  });
  URL_USERINFO_RE.lastIndex = 0;

  URL_QUERY_SECRET_RE.lastIndex = 0;
  out = out.replace(URL_QUERY_SECRET_RE, (full, prefix, val) => {
    if (isEnvVarPlaceholderOnly(val) || /^\[redacted-secret\]$/i.test(val)) {
      return full;
    }
    stats.secretsScrubbed += 1;
    return `${prefix}[redacted-secret]`;
  });
  URL_QUERY_SECRET_RE.lastIndex = 0;

  GENERIC_ASSIGN_SECRET_RE.lastIndex = 0;
  out = out.replace(GENERIC_ASSIGN_SECRET_RE, (full, key, sep, quote, val) => {
    if (
      isEnvVarPlaceholderOnly(val) ||
      /^(?:example|dummy|placeholder|redacted(?:-secret)?|\[redacted-secret\]|xxxx|\*\*\*\*|fake)$/i.test(val)
    ) {
      return full;
    }
    stats.secretsScrubbed += 1;
    return `${key}${sep}${quote}[redacted-secret]${quote}`;
  });
  GENERIC_ASSIGN_SECRET_RE.lastIndex = 0;

  // Scrub Base64-encoded secrets (full tokens and underscore/dash/slash subtokens)
  const hasEncodedSecret = (cand) => {
    if (!cand || cand.length < 12) return false;
    const dec = decodeBase64Text(cand);
    if (!dec) return false;
    const norm = normalizeUnicode(dec);
    return Boolean(findSensitiveMatch(norm) || detectEmbeddedSecretReason(norm));
  };
  out = out.replace(/(?<![A-Za-z0-9+/_-])[A-Za-z0-9+/_-]{12,16384}={0,2}/g, (tok) => {
    if (hasEncodedSecret(tok)) {
      stats.secretsScrubbed += 1;
      return '[redacted-secret]';
    }
    if (/[_/-]/.test(tok)) {
      const parts = tok.split(/([_/-])/);
      let changed = false;
      const rebuilt = parts.map((p) => {
        if (p.length >= 12 && hasEncodedSecret(p)) {
          changed = true;
          stats.secretsScrubbed += 1;
          return '[redacted-secret]';
        }
        return p;
      });
      if (changed) return rebuilt.join('');
    }
    return tok;
  });

  // Scrub local absolute home paths (/Users/..., /home/..., C:\...)
  LOCAL_HOME_PATH_RE.lastIndex = 0;
  out = out.replace(LOCAL_HOME_PATH_RE, () => {
    stats.localPathsScrubbed += 1;
    return '[redacted-path]';
  });
  LOCAL_HOME_PATH_RE.lastIndex = 0;

  // Fallback SENSITIVE_TEXT check for private keys / remaining tokens while preserving safe URLs without userinfo
  SENSITIVE_TEXT.lastIndex = 0;
  out = out.replace(SENSITIVE_TEXT, (match) => {
    if (/^https?:\/\//i.test(match)) {
      return match;
    }
    stats.secretsScrubbed += 1;
    return '[redacted-secret]';
  });
  SENSITIVE_TEXT.lastIndex = 0;

  return out;
}

function normalizeFenceConfusables(text) {
  return String(text || '')
    .replace(FULLWIDTH_ASCII_RE, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(CONFUSABLE_BRACKET_RE, (ch) => CONFUSABLE_BRACKET_MAP[ch] || ch)
    .replace(CONFUSABLE_SLASH_RE, '/')
    .replace(CONFUSABLE_HYPHEN_RE, '-')
    .replace(CONFUSABLE_UNDERSCORE_RE, '_');
}

function escapeFenceAndWireTags(text, stats) {
  let out = normalizeFenceConfusables(text);

  UNTRUSTED_FENCE_PREFIX_RE.lastIndex = 0;
  out = out.replace(UNTRUSTED_FENCE_PREFIX_RE, (tag) => {
    stats.nestedTagsEscaped += 1;
    return tag.replace(/</g, '&lt;').replace(/>/g, '&gt;');
  });
  UNTRUSTED_FENCE_PREFIX_RE.lastIndex = 0;

  // Also neutralize any partial/split untrusted_external_human_data closing sequence
  out = out.replace(/<\s*\/?\s*untrusted_(?:external_human_data|event_data|cross_effort_data)?/gi, (part) => {
    if (/untrusted_/i.test(part)) {
      stats.nestedTagsEscaped += 1;
      return part.replace(/</g, '&lt;');
    }
    return part;
  });

  WIRE_TAG_CLOSED_RE.lastIndex = 0;
  out = out.replace(WIRE_TAG_CLOSED_RE, (_m, prefix, rest) => {
    stats.wireTagsNeutralized += 1;
    return `(neutralized:${String(prefix).toUpperCase()}:${String(rest).trim()})`;
  });
  WIRE_TAG_CLOSED_RE.lastIndex = 0;

  WIRE_TAG_UNCLOSED_RE.lastIndex = 0;
  out = out.replace(WIRE_TAG_UNCLOSED_RE, (_m, prefix, rest) => {
    stats.wireTagsNeutralized += 1;
    return `(neutralized:${String(prefix).toUpperCase()}:${String(rest).trim()})`;
  });
  WIRE_TAG_UNCLOSED_RE.lastIndex = 0;

  return out;
}

function sanitizeUntrustedBody(rawText) {
  const stats = {
    ansiStripped: 0,
    controlStripped: 0,
    bidiStripped: 0,
    nestedTagsEscaped: 0,
    wireTagsNeutralized: 0,
    secretsScrubbed: 0,
    localPathsScrubbed: 0,
  };

  let out = String(rawText ?? '');
  for (let pass = 0; pass < 6; pass += 1) {
    const before = out;

    for (const re of [ANSI_OSC_RE, ANSI_STR_RE, ANSI_CSI_RE, ANSI_C1_RE, ANSI_ESC2_RE]) {
      re.lastIndex = 0;
      out = out.replace(re, () => {
        stats.ansiStripped += 1;
        return '';
      });
      re.lastIndex = 0;
    }

    BIDI_CHAR_RE.lastIndex = 0;
    out = out.replace(BIDI_CHAR_RE, () => {
      stats.bidiStripped += 1;
      return '';
    });
    BIDI_CHAR_RE.lastIndex = 0;

    const noInvis = stripInvisibleChars(out);
    if (noInvis !== out) {
      stats.controlStripped += 1;
      out = noInvis;
    }

    out = out.replace(/\r\n?/g, '\n');

    DISALLOWED_CTRL_RE.lastIndex = 0;
    out = out.replace(DISALLOWED_CTRL_RE, () => {
      stats.controlStripped += 1;
      return '';
    });
    DISALLOWED_CTRL_RE.lastIndex = 0;

    out = scrubUntrustedSecrets(out, stats);
    out = escapeFenceAndWireTags(out, stats);

    if (out === before) break;
  }

  return { text: out, stats };
}

function truncateUtf8ToByteBudget(text, maxBytes) {
  const str = String(text || '');
  if (maxBytes <= 0) return '';
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str;
  const chars = Array.from(str);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const slice = chars.slice(0, mid).join('');
    if (Buffer.byteLength(slice, 'utf8') <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return chars.slice(0, lo).join('');
}

function boundJsonDepth(
  val,
  maxDepth = 32,
  depth = 0,
  seen = new WeakSet(),
  budget = { nodes: 0, maxNodes: 50000 }
) {
  if (val === null || typeof val !== 'object') return val;
  if (val instanceof Date || Buffer.isBuffer(val)) return val;
  if (seen.has(val)) return '[Circular]';
  if (depth >= maxDepth) return '[max-depth-exceeded]';
  if (budget.nodes >= budget.maxNodes) return '[node-limit-exceeded]';
  budget.nodes += 1;
  seen.add(val);
  try {
    if (Array.isArray(val)) {
      return val.map((item) => boundJsonDepth(item, maxDepth, depth + 1, seen, budget));
    }
    const out = {};
    for (const key of Object.keys(val)) {
      if (DANGEROUS_KEYS.has(key)) continue;
      if (budget.nodes >= budget.maxNodes) break;
      Object.defineProperty(out, key, {
        value: boundJsonDepth(val[key], maxDepth, depth + 1, seen, budget),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  } finally {
    seen.delete(val);
  }
}

function fenceUntrustedPayload(source, rawPayload, options = {}) {
  const safeSource = typeof source === 'string' ? source.trim() : '';
  if (!safeSource || !SOURCE_ID_RE.test(safeSource)) {
    throw makeError(
      'INVALID_SOURCE',
      `Invalid observability source "${source}" (expected /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/)`
    );
  }

  let effectiveMaxBytes = DEFAULT_MAX_EVIDENCE_BYTES;
  let cappedToHardCeiling = false;
  if (options.maxBytes !== undefined && options.maxBytes !== null) {
    const parsedMax = Number(options.maxBytes);
    if (!Number.isInteger(parsedMax) || parsedMax < 256) {
      throw makeError('INVALID_MAX_BYTES', `maxBytes must be an integer >= 256 (got ${options.maxBytes})`);
    }
    if (parsedMax > HARD_MAX_RESPONSE_BYTES) {
      effectiveMaxBytes = HARD_MAX_RESPONSE_BYTES;
      cappedToHardCeiling = true;
    } else {
      effectiveMaxBytes = parsedMax;
    }
  }

  let rawStr;
  if (Buffer.isBuffer(rawPayload)) {
    rawStr = rawPayload.toString('utf8');
  } else if (typeof rawPayload === 'string') {
    rawStr = rawPayload;
  } else if (rawPayload === undefined || rawPayload === null) {
    rawStr = '';
  } else {
    rawStr = JSON.stringify(stableSortKeys(boundJsonDepth(rawPayload, 32)), null, 2);
  }

  const rawBytes = Buffer.byteLength(rawStr, 'utf8');
  const { text: sanitizedBody, stats } = sanitizeUntrustedBody(rawStr);

  const openTag = `<${FENCE_TAG_NAME} source="${safeSource}">\n`;
  const closeTag = `\n</${FENCE_TAG_NAME}>`;
  const wrapperBytes = Buffer.byteLength(openTag, 'utf8') + Buffer.byteLength(closeTag, 'utf8');
  const marker = '\n...[truncated]';
  const markerBytes = Buffer.byteLength(marker, 'utf8');

  let finalBody = sanitizedBody;
  let truncated = false;
  const maxBodyBytes = Math.max(0, effectiveMaxBytes - wrapperBytes);

  if (Buffer.byteLength(finalBody, 'utf8') > maxBodyBytes) {
    truncated = true;
    const sliceBudget = Math.max(0, maxBodyBytes - markerBytes);
    let clipped = truncateUtf8ToByteBudget(finalBody, sliceBudget);
    // Re-sanitize clipped tail so no partial fence or wire tag survives truncation
    clipped = escapeFenceAndWireTags(clipped, stats);
    if (Buffer.byteLength(clipped, 'utf8') > sliceBudget) {
      clipped = truncateUtf8ToByteBudget(clipped, sliceBudget);
    }
    finalBody = sliceBudget > 0 ? `${clipped}${marker}` : truncateUtf8ToByteBudget(marker.trimStart(), maxBodyBytes);
  }

  const fenced = `${openTag}${finalBody}${closeTag}`;
  const bytes = Buffer.byteLength(fenced, 'utf8');

  return {
    ok: true,
    source: safeSource,
    fenced,
    bytes,
    rawBytes,
    maxBytes: effectiveMaxBytes,
    truncated,
    cappedToHardCeiling,
    sanitization: stats,
  };
}

function sanitizeSourceId(rawSource) {
  if (typeof rawSource !== 'string') return null;
  const trimmed = rawSource.trim();
  return SOURCE_ID_RE.test(trimmed) ? trimmed : null;
}

function unwrapFencedPayload(input) {
  let text = '';
  let source = null;

  if (input && typeof input === 'object' && !Array.isArray(input) && typeof input.fenced === 'string') {
    text = input.fenced;
    source = sanitizeSourceId(input.source);
  } else if (typeof input === 'string') {
    text = input;
  } else {
    return { source: null, rawObject: input, rawText: null };
  }

  const trimmed = text.trim();
  const openMatch =
    /^<untrusted_external_human_data\s+source="([A-Za-z0-9][A-Za-z0-9._:-]{0,63})">[ \t]*\r?\n?/i.exec(
      trimmed
    );
  const closeFence = '</untrusted_external_human_data>';
  let inner = text;
  if (openMatch && trimmed.toLowerCase().endsWith(closeFence)) {
    inner = trimmed.slice(openMatch[0].length, trimmed.length - closeFence.length);
    if (inner.endsWith('\n')) inner = inner.slice(0, -1);
    if (!source) source = sanitizeSourceId(openMatch[1]);
  }

  let cleanInner = inner.trimEnd();
  if (cleanInner.endsWith('\n...[truncated]')) {
    cleanInner = cleanInner.slice(0, -'\n...[truncated]'.length);
  }
  cleanInner = cleanInner.trim();
  if (cleanInner.startsWith('{') || cleanInner.startsWith('[')) {
    try {
      const parsed = JSON.parse(cleanInner);
      return { source, rawObject: parsed, rawText: cleanInner };
    } catch {
      // Fall through to plain-text / NDJSON parser
    }
  }
  return { source, rawObject: null, rawText: inner };
}

function parseTimestampMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    if (raw >= 1e17) return Math.floor(raw / 1e6); // nanoseconds -> ms
    if (raw >= 1e14) return Math.floor(raw / 1e3); // microseconds -> ms
    if (raw >= 1e11) return Math.floor(raw); // ms
    if (raw >= 1e9) return Math.floor(raw * 1000); // seconds -> ms
    return raw;
  }
  if (typeof raw === 'string' && raw.trim()) {
    const s = raw.trim();
    if (/^\d{10,19}(?:\.\d+)?$/.test(s)) {
      return parseTimestampMs(Number(s));
    }
    const ms = Date.parse(s);
    if (!Number.isNaN(ms)) return ms;
  }
  return null;
}

function cleanHintMessage(raw) {
  const { text } = sanitizeUntrustedBody(String(raw || ''));
  return neutralizeControlTags(sanitizeText(text, 220));
}

function formatTsIso(ms, rawTs) {
  if (typeof ms === 'number' && Number.isFinite(ms) && ms > 1e11) {
    try {
      return new Date(ms).toISOString();
    } catch {
      // ignore
    }
  }
  if (rawTs !== undefined && rawTs !== null) {
    const cleaned = cleanHintMessage(String(rawTs).slice(0, 64));
    return cleaned ? cleaned.slice(0, 48) : null;
  }
  return null;
}

function normalizeSignalLevel(rawLevel, isError, isWarning) {
  const s = String(rawLevel || '').trim().toLowerCase();
  if (s === 'fatal' || s === 'critical' || s === 'panic') return s;
  if (s === 'error' || s === 'err') return 'error';
  if (s === 'warn' || s === 'warning') return 'warn';
  if (s === 'info' || s === 'information') return 'info';
  if (s === 'debug' || s === 'trace') return 'debug';
  if (isError) return 'error';
  if (isWarning) return 'warn';
  return 'unknown';
}

function classifySignalLevel(levelRaw, message, statusCode, isErrorFlag) {
  const level = String(levelRaw || '').trim().toLowerCase();
  const msg = String(message || '').toLowerCase();
  const code = Number(statusCode);

  const isError =
    Boolean(isErrorFlag) ||
    level === 'error' ||
    level === 'fatal' ||
    level === 'critical' ||
    level === 'panic' ||
    (Number.isFinite(code) && code >= 500) ||
    /\b(?:fatal|panic|uncaught|unhandled|exception|crash|aborted|oomkilled|segfault|500|502|503|504|econnrefused|deadlock)\b/.test(
      msg
    );

  const isWarning =
    !isError &&
    (level === 'warn' ||
      level === 'warning' ||
      (Number.isFinite(code) && code >= 400) ||
      /\b(?:warn|warning|retry|retrying|backoff|timeout|timed out|degraded|slow|queue full|throttl|rate limit|429|lock|busy|sqlite_busy|stale|fallback|skew|mismatch|drift)\b/.test(
        msg
      ));

  return { isError, isWarning };
}

function extractEventsFromObject(obj, depth = 0) {
  if (!obj || typeof obj !== 'object' || depth > 8) return [];
  const events = [];
  const pushEvent = (ev) => {
    const message = cleanHintMessage(ev.message || ev.name || ev.title || ev.category || '');
    if (!message) return;
    const tsMs = parseTimestampMs(ev.timestamp);
    const { isError, isWarning } = classifySignalLevel(ev.level, message, ev.statusCode, ev.isError);
    events.push({
      tsMs,
      timestamp: formatTsIso(tsMs, ev.timestamp),
      order: events.length,
      service: cleanHintMessage(ev.service || ev.component || ''),
      level: normalizeSignalLevel(ev.level, isError, isWarning),
      message,
      spanId: ev.spanId ? cleanHintMessage(String(ev.spanId).slice(0, 32)) : null,
      parentSpanId: ev.parentSpanId ? cleanHintMessage(String(ev.parentSpanId).slice(0, 32)) : null,
      isError,
      isWarning,
    });
  };

  if (Array.isArray(obj)) {
    const cap = Math.min(obj.length, 500);
    for (let i = 0; i < cap; i += 1) {
      const item = obj[i];
      if (!item || typeof item !== 'object') continue;
      const sub = extractEventsFromObject(item, depth + 1);
      if (sub.length > 0) {
        for (const ev of sub) {
          events.push({ ...ev, order: events.length });
        }
      } else {
        pushEvent({
          timestamp: item.timestamp || item.dateCreated || item.ts || item.time,
          service: item.service || item.component || item.culprit || item.logger,
          level: item.level || item.severity,
          message: item.message || item.msg || item.title || item.name || item.event,
          statusCode: item.statusCode || item.status,
          isError: item.error === true,
        });
      }
    }
    return events;
  }

  // Sentry breadcrumbs + exceptions
  const crumbs =
    (obj.breadcrumbs && Array.isArray(obj.breadcrumbs.values) && obj.breadcrumbs.values) ||
    (Array.isArray(obj.breadcrumbs) && obj.breadcrumbs) ||
    null;
  if (crumbs) {
    for (const c of crumbs) {
      if (!c || typeof c !== 'object') continue;
      pushEvent({
        timestamp: c.timestamp || c.ts,
        service: c.category || c.type,
        level: c.level,
        message: c.message || (c.data && (c.data.url || c.data.reason || JSON.stringify(c.data))) || c.category,
        statusCode: c.data && c.data.status_code,
      });
    }
  }
  if (Array.isArray(obj.entries)) {
    for (const entry of obj.entries) {
      if (!entry || typeof entry !== 'object') continue;
      if (entry.type === 'breadcrumbs' && entry.data && Array.isArray(entry.data.values)) {
        for (const c of entry.data.values) {
          if (!c || typeof c !== 'object') continue;
          pushEvent({
            timestamp: c.timestamp,
            service: c.category,
            level: c.level,
            message: c.message || c.category,
            statusCode: c.data && c.data.status_code,
          });
        }
      }
      if (entry.type === 'exception' && entry.data && Array.isArray(entry.data.values)) {
        for (const ex of entry.data.values) {
          if (!ex || typeof ex !== 'object') continue;
          pushEvent({
            timestamp: obj.dateCreated || obj.timestamp,
            service: ex.module || obj.culprit || obj.platform,
            level: 'error',
            message: `${ex.type || 'Exception'}: ${ex.value || ''}`,
            isError: true,
          });
        }
      }
    }
  }
  if (obj.exception && Array.isArray(obj.exception.values)) {
    for (const ex of obj.exception.values) {
      if (!ex || typeof ex !== 'object') continue;
      pushEvent({
        timestamp: obj.timestamp || obj.dateCreated,
        service: ex.module || obj.culprit,
        level: 'error',
        message: `${ex.type || 'Exception'}: ${ex.value || ''}`,
        isError: true,
      });
    }
  }
  if (obj.message && !crumbs && !Array.isArray(obj.spans) && !Array.isArray(obj.resourceSpans)) {
    pushEvent({
      timestamp: obj.timestamp || obj.dateCreated || obj.ts,
      service: obj.culprit || obj.service || obj.logger,
      level: obj.level || 'error',
      message: obj.message,
      isError: obj.level === 'error' || obj.level === 'fatal',
    });
  }

  // OTel OTLP resourceSpans / batches
  const resourceSpans = Array.isArray(obj.resourceSpans)
    ? obj.resourceSpans
    : (Array.isArray(obj.batches) ? obj.batches : null);
  if (resourceSpans) {
    for (const rs of resourceSpans) {
      if (!rs || typeof rs !== 'object') continue;
      let svc = '';
      const attrs = rs.resource && Array.isArray(rs.resource.attributes) ? rs.resource.attributes : [];
      for (const a of attrs) {
        if (a && a.key === 'service.name' && a.value) {
          svc = a.value.stringValue || a.value.value || '';
        }
      }
      const scopeList = Array.isArray(rs.scopeSpans)
        ? rs.scopeSpans
        : (Array.isArray(rs.instrumentationLibrarySpans) ? rs.instrumentationLibrarySpans : []);
      for (const sc of scopeList) {
        if (!sc || typeof sc !== 'object') continue;
        const spans = Array.isArray(sc.spans) ? sc.spans : [];
        for (const sp of spans) {
          if (!sp || typeof sp !== 'object') continue;
          const statusCode = sp.status && (sp.status.code === 2 || sp.status.code === 'STATUS_CODE_ERROR') ? 500 : 200;
          const isErr = statusCode >= 500;
          pushEvent({
            timestamp: sp.startTimeUnixNano || sp.startTime,
            service: svc,
            level: isErr ? 'error' : 'info',
            message: `${sp.name || 'span'}${sp.status && sp.status.message ? `: ${sp.status.message}` : ''}`,
            spanId: sp.spanId,
            parentSpanId: sp.parentSpanId,
            statusCode,
            isError: isErr,
          });
          if (Array.isArray(sp.events)) {
            for (const sev of sp.events) {
              if (!sev || typeof sev !== 'object') continue;
              pushEvent({
                timestamp: sev.timeUnixNano || sev.timestamp || sp.startTimeUnixNano,
                service: svc,
                level: isErr ? 'error' : 'info',
                message: `${sp.name || 'span'} -> ${sev.name || 'event'}`,
                spanId: sp.spanId,
                parentSpanId: sp.parentSpanId,
                isError: isErr,
              });
            }
          }
        }
      }
    }
  }

  // Jaeger / generic spans
  const traceList = obj.data && Array.isArray(obj.data) ? obj.data : null;
  if (traceList) {
    for (const item of traceList) {
      if (item && Array.isArray(item.spans)) {
        const procMap = item.processes && typeof item.processes === 'object' ? item.processes : null;
        for (const sp of item.spans) {
          if (!sp || typeof sp !== 'object') continue;
          const hasErrTag = Array.isArray(sp.tags) && sp.tags.some((t) => t && t.key === 'error' && t.value === true);
          const resolvedService =
            (procMap && sp.processID && procMap[sp.processID] && procMap[sp.processID].serviceName) ||
            sp.processID ||
            sp.service;
          const childOfRef = Array.isArray(sp.references)
            ? sp.references.find((r) => r && r.refType === 'CHILD_OF' && (r.spanID || r.spanId))
            : null;
          const resolvedParentSpanId =
            sp.parentSpanId ||
            (childOfRef ? (childOfRef.spanID || childOfRef.spanId) : null);
          pushEvent({
            timestamp: sp.startTime || sp.timestamp,
            service: resolvedService,
            level: hasErrTag ? 'error' : 'info',
            message: sp.operationName || sp.name || 'span',
            spanId: sp.spanID || sp.spanId,
            parentSpanId: resolvedParentSpanId,
            isError: hasErrTag,
          });
        }
      }
      // Loki data.result[].values = [[tsNs, line], ...]
      if (item && Array.isArray(item.values)) {
        const svc = item.stream && (item.stream.service || item.stream.app || item.stream.job) ? (item.stream.service || item.stream.app || item.stream.job) : '';
        const streamLevel = item.stream && item.stream.level ? item.stream.level : '';
        for (const pair of item.values) {
          if (!Array.isArray(pair) || pair.length < 2) continue;
          pushEvent({
            timestamp: pair[0],
            service: svc,
            level: streamLevel,
            message: pair[1],
          });
        }
      }
    }
  }

  if (obj.data && Array.isArray(obj.data.result)) {
    for (const res of obj.data.result) {
      if (!res || !Array.isArray(res.values)) continue;
      const svc = res.stream && (res.stream.service || res.stream.app || res.stream.job) ? (res.stream.service || res.stream.app || res.stream.job) : '';
      const streamLevel = res.stream && res.stream.level ? res.stream.level : '';
      for (const pair of res.values) {
        if (!Array.isArray(pair) || pair.length < 2) continue;
        pushEvent({
          timestamp: pair[0],
          service: svc,
          level: streamLevel,
          message: pair[1],
        });
      }
    }
  }

  if (Array.isArray(obj.spans)) {
    for (const sp of obj.spans) {
      if (!sp || typeof sp !== 'object') continue;
      const isErr = Boolean(sp.error || (sp.status && String(sp.status).toLowerCase().includes('err')) || Number(sp.statusCode) >= 500);
      pushEvent({
        timestamp: sp.timestamp || sp.startTime || sp.startTimeUnixNano,
        service: sp.service || sp.component,
        level: sp.level || (isErr ? 'error' : 'info'),
        message: sp.message || sp.name || sp.operationName,
        spanId: sp.spanId,
        parentSpanId: sp.parentSpanId,
        statusCode: sp.statusCode,
        isError: isErr,
      });
    }
  }

  if (Array.isArray(obj.events) || Array.isArray(obj.logs)) {
    const list = Array.isArray(obj.events) ? obj.events : obj.logs;
    for (const ev of list) {
      if (typeof ev === 'string') {
        pushEvent({ message: ev });
      } else if (ev && typeof ev === 'object') {
        pushEvent({
          timestamp: ev.timestamp || ev.ts || ev.time,
          service: ev.service || ev.component || ev.logger,
          level: ev.level || ev.severity,
          message: ev.message || ev.msg || ev.name,
          statusCode: ev.statusCode || ev.status,
          isError: ev.error === true,
        });
      }
    }
  }

  return events;
}

function extractEventsFromText(rawText) {
  const events = [];
  const allLines = String(rawText || '').split(/\r?\n/);
  const lines = allLines.length > 4000
    ? [...allLines.slice(0, 2000), ...allLines.slice(-2000)]
    : allLines;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object') {
          const msg = cleanHintMessage(parsed.message || parsed.msg || parsed.error || parsed.event || trimmed);
          const rawTs = parsed.timestamp || parsed.ts || parsed.time;
          const tsMs = parseTimestampMs(rawTs);
          const { isError, isWarning } = classifySignalLevel(parsed.level || parsed.severity, msg, parsed.statusCode, parsed.error === true);
          events.push({
            tsMs,
            timestamp: formatTsIso(tsMs, rawTs),
            order: events.length,
            service: cleanHintMessage(parsed.service || parsed.component || ''),
            level: normalizeSignalLevel(parsed.level || parsed.severity, isError, isWarning),
            message: msg,
            spanId: null,
            parentSpanId: null,
            isError,
            isWarning,
          });
          continue;
        }
      } catch {
        // treat as plain log line
      }
    }

    const tsMatch = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?|\d{10,19}(?:\.\d+)?)\]?\s*(.*)$/.exec(trimmed);
    const rawTs = tsMatch ? tsMatch[1] : null;
    const body = tsMatch ? tsMatch[2] : trimmed;
    const lvlMatch = /\b(FATAL|CRITICAL|ERROR|WARN(?:ING)?|INFO|DEBUG)\b/i.exec(body);
    const msg = cleanHintMessage(body);
    if (!msg) continue;
    const tsMs = parseTimestampMs(rawTs);
    const { isError, isWarning } = classifySignalLevel(lvlMatch ? lvlMatch[1] : '', msg, null, false);
    events.push({
      tsMs,
      timestamp: formatTsIso(tsMs, rawTs),
      order: events.length,
      service: '',
      level: normalizeSignalLevel(lvlMatch ? lvlMatch[1] : '', isError, isWarning),
      message: msg,
      spanId: null,
      parentSpanId: null,
      isError,
      isWarning,
    });
  }
  return events;
}

function inferCandidateFailureClasses(events) {
  const corpus = events.map((e) => `${e.level} ${e.message}`).join('\n').toLowerCase();
  const hits = [];
  const add = (cls) => {
    if (ALLOWED_FAILURE_CLASSES.has(cls) && !hits.includes(cls)) hits.push(cls);
  };
  if (/\b(?:race|concurrent|lock|lease|deadlock|sqlite_busy|split-brain|stale)\b/.test(corpus)) add('state-race');
  if (/\b(?:retry|retrying|backoff|timeout|timed out|429|503|circuit|storm|rate limit)\b/.test(corpus)) add('retry-storm');
  if (/\b(?:partial|corrupt|half-written|truncated write|skew|outbox|flush)\b/.test(corpus)) add('partial-write');
  if (/\b(?:schema|drift|mismatch|missing field|unexpected type|migration|version)\b/.test(corpus)) add('schema-drift');
  if (/\b(?:invalid|malformed|unvalidated|400|parse error|bad input|null pointer)\b/.test(corpus)) add('unvalidated-edge');
  if (/\b(?:auth|unauthorized|forbidden|401|403|token expired|permission|bypass)\b/.test(corpus)) add('auth-bypass');
  if (/\b(?:oom|memory|pool exhausted|fd limit|leak|too many open files|queue full)\b/.test(corpus)) add('resource-leak');
  if (/\b(?:truncat|budget|maxbytes|overflow|dropped)\b/.test(corpus)) add('budget-truncation');
  if (/\b(?:swallowed|ignored|fallback|empty catch|masked)\b/.test(corpus)) add('symptom-mask');
  if (hits.length === 0 && events.some((e) => e.isError || e.isWarning)) add('unvalidated-edge');
  return hits;
}

function summarizeTimelinePoint(ev) {
  if (!ev) return null;
  return {
    ...(ev.timestamp ? { timestamp: ev.timestamp } : {}),
    ...(ev.service ? { service: ev.service } : {}),
    level: ev.level,
    message: ev.message,
  };
}

function extractTimelineHints(fencedOrParsedTrace, options = {}) {
  const maxBytes = options.maxBytes !== undefined
    ? Math.min(MAX_OUTPUT_BYTES, Math.max(256, Number(options.maxBytes) || MAX_OUTPUT_BYTES))
    : MAX_OUTPUT_BYTES;

  const unwrapped = unwrapFencedPayload(fencedOrParsedTrace);
  const resolvedSource = unwrapped.source || sanitizeSourceId(options.source);
  let events = [];
  if (unwrapped.rawObject && typeof unwrapped.rawObject === 'object') {
    events = extractEventsFromObject(unwrapped.rawObject);
  }
  if (events.length === 0 && unwrapped.rawText) {
    events = extractEventsFromText(unwrapped.rawText);
  }

  for (let i = 0; i < events.length; i += 1) {
    events[i].order = i;
  }

  // Strict weak ordering: dated events chronologically first, undated events after in arrival order
  events.sort((a, b) => {
    const aHas = a.tsMs !== null && Number.isFinite(a.tsMs);
    const bHas = b.tsMs !== null && Number.isFinite(b.tsMs);
    if (aHas && bHas) {
      if (a.tsMs !== b.tsMs) return a.tsMs - b.tsMs;
      return a.order - b.order;
    }
    if (aHas !== bHas) return aHas ? -1 : 1;
    return a.order - b.order;
  });

  const t0Event = events[0] || null;
  const errorEvents = events.filter((e) => e.isError);
  const warnEvents = events.filter((e) => e.isWarning);

  const symptomEvent =
    errorEvents.length > 0
      ? errorEvents[errorEvents.length - 1]
      : (events.length > 0 ? events[events.length - 1] : null);
  const symptomIdx = symptomEvent ? events.indexOf(symptomEvent) : -1;

  const precedesOrMatchesSymptom = (ev) => {
    const idx = events.indexOf(ev);
    if (symptomIdx < 0 || idx < 0) return true;
    if (idx > symptomIdx) return false;
    if (
      ev.tsMs !== null &&
      symptomEvent.tsMs !== null &&
      ev.tsMs > symptomEvent.tsMs
    ) {
      return false;
    }
    return true;
  };

  let divergenceEvent = null;
  const priorWarns = warnEvents.filter(precedesOrMatchesSymptom);
  if (priorWarns.length > 0) {
    divergenceEvent = priorWarns[0];
  } else if (errorEvents.length > 1) {
    divergenceEvent = errorEvents[0];
  } else if (events.length >= 3 && symptomIdx >= 1) {
    divergenceEvent = symptomIdx > 1 ? events[1] : events[0];
  } else {
    divergenceEvent = symptomEvent || t0Event;
  }

  const candidateFailureClasses = inferCandidateFailureClasses(events);
  const t0Text = t0Event ? t0Event.message : 'no initial event observed';
  const divText = divergenceEvent ? divergenceEvent.message : 'no divergence observed';
  const symText = symptomEvent ? symptomEvent.message : 'no terminal symptom observed';

  const rawPayload = {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    ...(resolvedSource ? { source: resolvedSource } : {}),
    eventCount: events.length,
    errorCount: errorEvents.length,
    warningCount: warnEvents.length,
    candidateFailureClasses,
    timeline: {
      t0: summarizeTimelinePoint(t0Event),
      divergence: summarizeTimelinePoint(divergenceEvent),
      symptom: summarizeTimelinePoint(symptomEvent),
    },
    causalChainHint: `T_0 (${t0Text}) -> divergence (${divText}) -> symptom (${symText})`,
    events: events.slice(0, 12).map(summarizeTimelinePoint),
  };

  const compacted = compactPayload(rawPayload, {
    maxBytes,
    trailingNewline: true,
    preserveKeys: new Set(['schema', 'toolId', 'source', 'causalChainHint']),
  });

  return compacted.data;
}

function readSafeFileForCli(filePath, rootDir, label) {
  const resolvedRoot = path.resolve(rootDir || process.cwd());
  assertNoAncestorSymlinks(resolvedRoot, 'root directory');
  const rootStat = assertNotSymlinkIfExists(resolvedRoot, 'root directory');
  if (!rootStat || !rootStat.isDirectory()) {
    throw makeError('INVALID_ROOT', `Invalid root directory: ${resolvedRoot}`);
  }
  const resolvedFile = path.isAbsolute(filePath)
    ? path.resolve(filePath)
    : path.resolve(resolvedRoot, filePath);
  const rel = path.relative(resolvedRoot, resolvedFile);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw makeError(
      'PATH_OUTSIDE_ROOT',
      `Refusing ${label} path outside --root directory: ${filePath}`
    );
  }
  return readRegularFileBounded(resolvedFile, MAX_INPUT_FILE_BYTES, label, resolvedRoot);
}

function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    subcommand: null,
    recipeId: null,
    filePath: null,
    source: null,
    maxBytes: null,
    outPath: null,
    rootDir: process.cwd(),
    enclave: false,
    json: true,
    help: false,
  };

  const positionals = [];
  const takeValue = (args, idx, inlineVal, flag) => {
    if (inlineVal !== null) {
      if (!inlineVal) throw makeError('INVALID_CLI', `Missing value for ${flag}`);
      return { val: inlineVal, nextIndex: idx };
    }
    if (idx + 1 >= args.length || String(args[idx + 1]).startsWith('-')) {
      throw makeError('INVALID_CLI', `Missing value for ${flag}`);
    }
    return { val: args[idx + 1], nextIndex: idx + 1 };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const raw = String(argv[i]);
    if (!raw.startsWith('-')) {
      positionals.push(raw);
      continue;
    }

    const eqIdx = raw.indexOf('=');
    const flag = eqIdx === -1 ? raw : raw.slice(0, eqIdx);
    const inlineVal = eqIdx === -1 ? null : raw.slice(eqIdx + 1);

    if (flag === '-h' || flag === '--help') {
      if (inlineVal !== null) throw makeError('INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.help = true;
      continue;
    }
    if (flag === '--json') {
      if (inlineVal !== null) throw makeError('INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.json = true;
      continue;
    }
    if (flag === '--enclave') {
      if (inlineVal !== null) throw makeError('INVALID_CLI', `Boolean flag ${flag} does not accept a value`);
      opts.enclave = true;
      continue;
    }
    if (flag === '--file' || flag === '-f') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.filePath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--recipe') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.recipeId = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--source' || flag === '-s') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.source = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--max-bytes') {
      const res = takeValue(argv, i, inlineVal, flag);
      const parsed = Number(res.val);
      if (!Number.isInteger(parsed) || parsed < 256) {
        throw makeError('INVALID_MAX_BYTES', `Invalid --max-bytes '${res.val}' (expected integer >= 256)`);
      }
      opts.maxBytes = parsed;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--out') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.outPath = res.val;
      i = res.nextIndex;
      continue;
    }
    if (flag === '--root') {
      const res = takeValue(argv, i, inlineVal, flag);
      opts.rootDir = res.val;
      i = res.nextIndex;
      continue;
    }

    throw makeError('INVALID_CLI', `Unknown CLI flag: ${raw}`);
  }

  if (opts.help) return opts;

  if (positionals.length === 0) {
    throw makeError('INVALID_CLI', 'Missing subcommand (expected: list, recipe, validate, fence)');
  }

  const sub = positionals[0].trim().toLowerCase();
  opts.subcommand = sub;

  if (sub === 'list') {
    if (positionals.length > 1) {
      throw makeError('INVALID_CLI', `Unexpected positional argument for list: ${positionals[1]}`);
    }
    return opts;
  }

  if (sub === 'recipe') {
    if (positionals.length > 2) {
      throw makeError('INVALID_CLI', `Unexpected positional argument for recipe: ${positionals[2]}`);
    }
    opts.recipeId = opts.recipeId || positionals[1] || null;
    if (!opts.recipeId) {
      throw makeError('INVALID_CLI', 'Missing recipe ID (expected: sentry, otel, or loki)');
    }
    return opts;
  }

  if (sub === 'validate') {
    if (positionals.length > 1) {
      throw makeError('INVALID_CLI', `Unexpected positional argument for validate: ${positionals[1]}`);
    }
    if (!opts.filePath && !opts.recipeId) {
      throw makeError('INVALID_CLI', 'validate requires --file <path> or --recipe <id>');
    }
    return opts;
  }

  if (sub === 'fence') {
    if (positionals.length > 1) {
      throw makeError('INVALID_CLI', `Unexpected positional argument for fence: ${positionals[1]}`);
    }
    if (!opts.source) {
      throw makeError('INVALID_CLI', 'fence requires --source <id>');
    }
    if (!opts.filePath) {
      throw makeError('INVALID_CLI', 'fence requires --file <path>');
    }
    return opts;
  }

  throw makeError('INVALID_CLI', `Unknown subcommand "${positionals[0]}" (expected: list, recipe, validate, fence)`);
}

function getHelpPayload() {
  return {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    usage: {
      list: 'node engine/observability-mcp.js list [--enclave] --json',
      recipe: 'node engine/observability-mcp.js recipe <sentry|otel|loki> [--enclave] --json',
      validate: 'node engine/observability-mcp.js validate --file <path> [--recipe <id>] [--enclave] [--root <dir>] --json',
      fence: 'node engine/observability-mcp.js fence --source <id> --file <path> [--max-bytes <n>] [--out <path>] [--root <dir>] --json',
    },
    defaults: {
      defaultMaxEvidenceBytes: DEFAULT_MAX_EVIDENCE_BYTES,
      hardMaxResponseBytes: HARD_MAX_RESPONSE_BYTES,
      recipes: RECIPE_IDS,
      fenceTag: FENCE_TAG_NAME,
    },
  };
}

function buildFenceCliResponse(fencedResult, hints, opts) {
  let fullReportPath = null;
  if (opts.outPath) {
    const written = writeOverflowArtifact(
      opts.outPath,
      {
        ok: true,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        source: fencedResult.source,
        fenced: fencedResult.fenced,
        fencedBytes: fencedResult.bytes,
        rawBytes: fencedResult.rawBytes,
        truncated: fencedResult.truncated,
        cappedToHardCeiling: fencedResult.cappedToHardCeiling,
        sanitization: fencedResult.sanitization,
        timelineHints: hints,
      },
      opts.rootDir,
      { prefix: 'observability-mcp', censor: false }
    );
    fullReportPath = written.relativePath;
  }

  // Keep default CLI JSON strictly <= 8192 UTF-8 bytes; allow up to 16384 hard ceiling when --max-bytes > 8192
  const stdoutBudget = opts.maxBytes !== null && opts.maxBytes > MAX_OUTPUT_BYTES
    ? Math.min(HARD_MAX_RESPONSE_BYTES, opts.maxBytes)
    : MAX_OUTPUT_BYTES;

  // Compact hints first without touching `fenced`
  const sanitizedHints = compactPayload(hints, {
    maxBytes: 2048,
    censor: false,
    preserveKeys: new Set(['causalChainHint']),
  }).data;

  const baseEnvelope = {
    ok: true,
    schema: SCHEMA_VERSION,
    toolId: TOOL_ID,
    ...(opts.enclave ? { enclave: true } : {}),
    source: fencedResult.source,
    bytes: fencedResult.bytes,
    rawBytes: fencedResult.rawBytes,
    maxBytes: fencedResult.maxBytes,
    truncated: fencedResult.truncated,
    cappedToHardCeiling: fencedResult.cappedToHardCeiling,
    sanitization: fencedResult.sanitization,
    ...(fullReportPath ? { fullReportPath } : {}),
    timelineHints: sanitizedHints,
    fenced: fencedResult.fenced,
  };

  const measureEnvelopeBytes = (env) =>
    Buffer.byteLength(`${JSON.stringify(stableSortKeys(env))}\n`, 'utf8');

  // Shrink fenced snippet using actual JSON-serialized byte length so Stage E never drops `fenced`
  if (measureEnvelopeBytes(baseEnvelope) > stdoutBudget) {
    const innerBody = fencedResult.fenced
      .replace(/^<untrusted_external_human_data[^>]*>\n?/, '')
      .replace(/\n?<\/untrusted_external_human_data>$/, '');

    let overhead = measureEnvelopeBytes({ ...baseEnvelope, fenced: '' });
    if (overhead > stdoutBudget - 512) {
      baseEnvelope.timelineHints = compactPayload(hints, {
        maxBytes: 512,
        censor: false,
        preserveKeys: new Set(['causalChainHint']),
      }).data;
      overhead = measureEnvelopeBytes({ ...baseEnvelope, fenced: '' });
    }

    const jsonFencedBudget = Math.max(128, stdoutBudget - overhead - 8);
    const initialJsonFencedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope.fenced), 'utf8');
    let trialMaxBytes = Math.max(
      256,
      Math.floor(fencedResult.bytes * (jsonFencedBudget / Math.max(1, initialJsonFencedBytes))) - 32
    );

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const reFenced = fenceUntrustedPayload(fencedResult.source, innerBody, {
        maxBytes: trialMaxBytes,
      });
      baseEnvelope.fenced = reFenced.fenced;
      baseEnvelope.bytes = reFenced.bytes;
      baseEnvelope.truncated = fencedResult.truncated || reFenced.truncated;
      const total = measureEnvelopeBytes(baseEnvelope);
      if (total <= stdoutBudget || trialMaxBytes <= 256) break;
      const curJsonFencedBytes = Buffer.byteLength(JSON.stringify(baseEnvelope.fenced), 'utf8');
      const scaled = Math.floor(trialMaxBytes * (jsonFencedBudget / Math.max(1, curJsonFencedBytes))) - 16;
      trialMaxBytes = Math.max(256, Math.min(Math.floor(trialMaxBytes * 0.8), scaled));
    }
  }

  // IMPORTANT: pass censor:false so compactPayload does NOT strip <untrusted_external_human_data> wrapper
  return compactPayload(baseEnvelope, {
    maxBytes: stdoutBudget,
    censor: false,
    trailingNewline: true,
    atomicKeys: ['fenced'],
    preserveKeys: new Set(['fenced', 'fullReportPath', 'schema', 'toolId', 'source']),
  });
}

function runCli(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  try {
    const opts = parseCliArgs(argv);
    if (opts.help) {
      const help = compactPayload(getHelpPayload(), { trailingNewline: true });
      io.stdout.write(`${help.json}\n`);
      return 0;
    }

    if (opts.subcommand === 'list') {
      const payload = listRecipes({ enclave: opts.enclave });
      const compacted = compactPayload(payload, { trailingNewline: true });
      io.stdout.write(`${compacted.json}\n`);
      return 0;
    }

    if (opts.subcommand === 'recipe') {
      const recipe = getRecipe(opts.recipeId, { enclave: opts.enclave });
      const payload = {
        ok: true,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        recipe,
      };
      const compacted = compactPayload(payload, { trailingNewline: true });
      io.stdout.write(`${compacted.json}\n`);
      return 0;
    }

    if (opts.subcommand === 'validate') {
      let target;
      if (opts.filePath) {
        const raw = readSafeFileForCli(opts.filePath, opts.rootDir, 'connector config');
        target = parseJsonPlainObject(raw, 'connector config');
      } else {
        target = opts.recipeId;
      }
      const result = validateConnectorConfig(target, {
        enclave: opts.enclave,
        recipeId: opts.recipeId,
      });
      const compacted = compactPayload(result, {
        trailingNewline: true,
        preserveKeys: new Set(['schema', 'toolId', 'connectorId']),
      });
      io.stdout.write(`${compacted.json}\n`);
      return result.valid ? 0 : 1;
    }

    if (opts.subcommand === 'fence') {
      const raw = readSafeFileForCli(opts.filePath, opts.rootDir, 'untrusted observability payload');
      const fencedResult = fenceUntrustedPayload(opts.source, raw, {
        maxBytes: opts.maxBytes,
      });
      let hintsInput = null;
      const trimmedRaw = raw.trim();
      if (trimmedRaw.startsWith('{') || trimmedRaw.startsWith('[')) {
        try {
          hintsInput = boundJsonDepth(JSON.parse(trimmedRaw), 32);
        } catch {
          hintsInput = null;
        }
      }
      const hints = hintsInput !== null
        ? extractTimelineHints(hintsInput, { source: opts.source })
        : extractTimelineHints(sanitizeUntrustedBody(raw).text, { source: opts.source });
      const compacted = buildFenceCliResponse(fencedResult, hints, opts);
      io.stdout.write(`${compacted.json}\n`);
      return 0;
    }

    throw makeError('INVALID_CLI', `Unhandled subcommand: ${opts.subcommand}`);
  } catch (err) {
    const errPayload = compactPayload(
      {
        ok: false,
        schema: SCHEMA_VERSION,
        toolId: TOOL_ID,
        code: (err && err.code) || 'OBSERVABILITY_MCP_ERROR',
        error: censorSensitiveText(err && err.message ? err.message : String(err)),
      },
      { trailingNewline: true }
    );
    io.stderr.write(`${errPayload.json}\n`);
    return 1;
  }
}

module.exports = {
  SCHEMA_VERSION,
  TOOL_ID,
  DEFAULT_MAX_EVIDENCE_BYTES,
  HARD_MAX_RESPONSE_BYTES,
  MAX_INPUT_FILE_BYTES,
  FENCE_TAG_NAME,
  OBSERVABILITY_RECIPES,
  RECIPE_IDS,
  listRecipes,
  getRecipe,
  validateConnectorConfig,
  fenceUntrustedPayload,
  extractTimelineHints,
  parseCliArgs,
  runCli,
};

if (require.main === module) {
  process.exitCode = runCli(process.argv.slice(2));
}
