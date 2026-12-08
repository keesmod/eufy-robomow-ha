import { readFile } from 'node:fs/promises';
import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';

/** Default. No route writes to the mower and every command route answers 403. */
export const OPERATING_MODE_OBSERVE_ONLY = 'observe_only';
/** Explicit opt-in. Requires `control_stop_route`. Enables the typed command routes. */
export const OPERATING_MODE_CONTROL = 'control';
export type OperatingMode = typeof OPERATING_MODE_OBSERVE_ONLY | typeof OPERATING_MODE_CONTROL;

/** Default. The state route reads the settings and the settings route answers 403. */
export const SETTINGS_MODE_READ_ONLY = 'read_only';
/**
 * Explicit opt-in, separate from `operating_mode`. Enables the settings route for the library's
 * writable settings. Rain and child protection stay read only in either mode.
 */
export const SETTINGS_MODE_WRITE = 'write';
export type SettingsMode = typeof SETTINGS_MODE_READ_ONLY | typeof SETTINGS_MODE_WRITE;

export const DEFAULT_PORT = 8090;
export const DEFAULT_BIND_ADDRESS = '127.0.0.1';
export const DEFAULT_DATA_DIR = '/data/eufy-mower';
export const DEFAULT_CLOUD_TIMEOUT_MS = 15_000;
export const DEFAULT_LOCAL_TIMEOUT_MS = 10_000;
/** A command is refused when the last successful state observation of that mower is older. */
export const DEFAULT_CONTROL_MAX_STATE_AGE_MS = 30_000;
/** Library read-back bound after every write. The library accepts 1000 to 60000. */
export const DEFAULT_CONTROL_READ_BACK_MS = 20_000;
/**
 * The integration's command timeout. A command's LAN part takes up to two `local_timeout_ms`
 * steps, to connect and then for the command, plus the read-back, and must stay below it.
 */
export const COMMAND_TIMEOUT_BUDGET_MS = 75_000;
export const MAX_OPTIONS_FILE_BYTES = 65_536;

/** Mower account credentials. Secret. Never logged, never part of any state response. */
export interface MowerCredentials {
  email: string;
  password: string;
  country: string;
}

export interface BridgeConfig {
  /** Bearer token that protects the private HTTP API. Secret. */
  token: string;
  credentials: MowerCredentials;
  port: number;
  bindAddress: string;
  /** Private directory that holds the mower session and bridge identity. */
  dataDir: string;
  operatingMode: OperatingMode;
  /** `write` enables the settings route and the library's settings opt-in. */
  settingsMode: SettingsMode;
  /** Deadline for each Eufy Home/Tuya request issued by the library. */
  cloudTimeoutMs: number;
  /** Deadline for connecting to a mower on the LAN and for each local query. */
  localTimeoutMs: number;
  /** LAN host per discovered mower id. Ids are the library's opaque 64-character identifiers. */
  hosts: Readonly<Record<string, string>>;
  /** LAN host used when exactly one mower is discovered and it has no entry in `hosts`. */
  host: string | null;
  /** Present only in `control` mode. The stop route is the operator's own words, passed to the library opt-in. */
  control: ControlConfig | null;
  /** Present when cloud provisioning or a private provisioning file enables the read-only map route. */
  maps: MapConfig | null;
}

export interface ControlConfig {
  stopRoute: string;
  maxStateAgeMs: number;
  readBackMs: number;
}

export interface MapConfig {
  /**
   * Absolute path of the operator's private provisioning file, the library's
   * `MapSessionProvisioning` as JSON. Read afresh for every acquisition, never logged or served.
   * Null selects fresh provisioning from the library's authenticated mower account.
   */
  provisioningFile: string | null;
  /** The mower the provisioning belongs to. Null means the sole discovered mower. */
  mowerId: string | null;
}

export class ConfigError extends Error {
  readonly key: string;
  readonly reason: string;
  constructor(key: string, reason: string) {
    super(`${key}: ${reason}`);
    this.key = key;
    this.reason = reason;
    this.name = 'ConfigError';
  }
}

/** Environment variable names. Every key is specific to the mower bridge. */
export const ENV = {
  token: 'EUFY_MOWER_BRIDGE_TOKEN',
  email: 'EUFY_MOWER_EMAIL',
  password: 'EUFY_MOWER_PASSWORD',
  country: 'EUFY_MOWER_COUNTRY',
  port: 'EUFY_MOWER_PORT',
  bind_address: 'EUFY_MOWER_BIND_ADDRESS',
  data_dir: 'EUFY_MOWER_DATA_DIR',
  operating_mode: 'EUFY_MOWER_OPERATING_MODE',
  settings_mode: 'EUFY_MOWER_SETTINGS_MODE',
  cloud_timeout_ms: 'EUFY_MOWER_CLOUD_TIMEOUT_MS',
  local_timeout_ms: 'EUFY_MOWER_LOCAL_TIMEOUT_MS',
  host: 'EUFY_MOWER_HOST',
  hosts: 'EUFY_MOWER_HOSTS',
  control_stop_route: 'EUFY_MOWER_CONTROL_STOP_ROUTE',
  control_max_state_age_ms: 'EUFY_MOWER_CONTROL_MAX_STATE_AGE_MS',
  control_read_back_ms: 'EUFY_MOWER_CONTROL_READ_BACK_MS',
  map_provisioning_file: 'EUFY_MOWER_MAP_PROVISIONING_FILE',
  map_provisioning_mode: 'EUFY_MOWER_MAP_PROVISIONING_MODE',
  map_mower_id: 'EUFY_MOWER_MAP_MOWER_ID',
  options_file: 'EUFY_MOWER_OPTIONS_FILE',
} as const;

/** Keys accepted in the JSON options file. Values are strings or, for numbers, integers. */
export type OptionKey = Exclude<keyof typeof ENV, 'options_file'>;
const OPTION_KEYS: readonly OptionKey[] = [
  'token',
  'email',
  'password',
  'country',
  'port',
  'bind_address',
  'data_dir',
  'operating_mode',
  'settings_mode',
  'cloud_timeout_ms',
  'local_timeout_ms',
  'host',
  'hosts',
  'control_stop_route',
  'control_max_state_age_ms',
  'control_read_back_ms',
  'map_provisioning_file',
  'map_provisioning_mode',
  'map_mower_id',
];

/** `hosts` is `id=host` pairs separated by commas, or an object of id to host in the options file. */
export type OptionValues = Partial<Record<Exclude<OptionKey, 'hosts'>, string | number>> & {
  hosts?: string | Readonly<Record<string, string>>;
};

export const MOWER_ID = /^[a-f0-9]{64}$/;
const HOSTNAME = /^(?=.{1,253}$)[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;

function host(key: OptionKey, value: string): string {
  if (isIP(value) !== 0 || HOSTNAME.test(value)) return value;
  throw new ConfigError(key, 'must be an IP address or host name');
}

function hosts(value: OptionValues['hosts']): Record<string, string> {
  const result: Record<string, string> = {};
  const pairs: [string, string][] =
    value === undefined || value === ''
      ? []
      : typeof value === 'string'
        ? value.split(',').map((pair) => {
            const separator = pair.indexOf('=');
            if (separator < 1) throw new ConfigError('hosts', 'must be id=host pairs separated by commas');
            return [pair.slice(0, separator).trim(), pair.slice(separator + 1).trim()];
          })
        : Object.entries(value);
  for (const [id, target] of pairs) {
    if (!MOWER_ID.test(id)) throw new ConfigError('hosts', 'contains an id that is not a 64-character mower id');
    if (id in result) throw new ConfigError('hosts', 'lists the same mower id twice');
    result[id] = host('hosts', target);
  }
  return result;
}

type Environment = Record<string, string | undefined>;

function text(values: OptionValues, key: Exclude<OptionKey, 'hosts'>): string | undefined {
  const value = values[key];
  if (value === undefined) return undefined;
  return typeof value === 'number' ? String(value) : value;
}

function integer(values: OptionValues, key: Exclude<OptionKey, 'hosts'>, fallback: number, min: number, max: number): number {
  const raw = text(values, key);
  if (raw === undefined || raw === '') return fallback;
  if (!/^-?\d{1,10}$/.test(raw)) throw new ConfigError(key, 'must be an integer');
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(key, `must be between ${min} and ${max}`);
  return value;
}

function required(values: OptionValues, key: Exclude<OptionKey, 'hosts'>): string {
  const value = text(values, key);
  if (value === undefined || value === '') throw new ConfigError(key, 'is required');
  return value;
}

/** Validates merged option values. Pure, so tests can cover every rule without files or processes. */
export function resolveConfig(values: OptionValues): BridgeConfig {
  const token = required(values, 'token');
  if (!/^[\x21-\x7e]{32,256}$/.test(token))
    throw new ConfigError('token', 'must contain 32 to 256 printable ASCII characters without spaces');
  const email = required(values, 'email');
  if (email.length > 254 || /\s/.test(email) || !email.includes('@'))
    throw new ConfigError('email', 'must be an email address');
  const password = required(values, 'password');
  if (password.length > 1024) throw new ConfigError('password', 'is too long');
  const country = required(values, 'country');
  if (!/^[A-Za-z]{2}$/.test(country)) throw new ConfigError('country', 'must be a two-letter country code');
  const port = integer(values, 'port', DEFAULT_PORT, 1, 65_535);
  const bindAddress = text(values, 'bind_address') || DEFAULT_BIND_ADDRESS;
  if (bindAddress !== 'localhost' && isIP(bindAddress) === 0)
    throw new ConfigError('bind_address', 'must be an IP address or localhost');
  const dataDir = text(values, 'data_dir') || DEFAULT_DATA_DIR;
  if (!isAbsolute(dataDir) || dataDir.includes('\0'))
    throw new ConfigError('data_dir', 'must be an absolute path');
  const operatingMode = text(values, 'operating_mode') || OPERATING_MODE_OBSERVE_ONLY;
  if (operatingMode !== OPERATING_MODE_OBSERVE_ONLY && operatingMode !== OPERATING_MODE_CONTROL)
    throw new ConfigError('operating_mode', `must be ${OPERATING_MODE_OBSERVE_ONLY} or ${OPERATING_MODE_CONTROL}`);
  const settingsMode = text(values, 'settings_mode') || SETTINGS_MODE_READ_ONLY;
  if (settingsMode !== SETTINGS_MODE_READ_ONLY && settingsMode !== SETTINGS_MODE_WRITE)
    throw new ConfigError('settings_mode', `must be ${SETTINGS_MODE_READ_ONLY} or ${SETTINGS_MODE_WRITE}`);
  const cloudTimeoutMs = integer(values, 'cloud_timeout_ms', DEFAULT_CLOUD_TIMEOUT_MS, 1000, 60_000);
  const localTimeoutMs = integer(values, 'local_timeout_ms', DEFAULT_LOCAL_TIMEOUT_MS, 1000, 60_000);
  const single = text(values, 'host');
  return {
    token,
    credentials: { email, password, country: country.toUpperCase() },
    port,
    bindAddress,
    dataDir,
    operatingMode,
    settingsMode,
    cloudTimeoutMs,
    localTimeoutMs,
    hosts: hosts(values.hosts),
    host: single ? host('host', single) : null,
    control: operatingMode === OPERATING_MODE_CONTROL ? control(values, localTimeoutMs) : null,
    maps: maps(values),
  };
}

/**
 * Cloud provisioning is an explicit opt-in. Existing file configurations keep their behavior.
 */
function maps(values: OptionValues): MapConfig | null {
  const provisioningFile = text(values, 'map_provisioning_file') ?? '';
  const mowerId = text(values, 'map_mower_id') ?? '';
  const mode = text(values, 'map_provisioning_mode') ?? 'file';
  if (mode !== 'file' && mode !== 'cloud') throw new ConfigError('map_provisioning_mode', 'must be file or cloud');
  if (mowerId && !MOWER_ID.test(mowerId)) throw new ConfigError('map_mower_id', 'must be a 64-character mower id');
  if (mode === 'cloud') {
    if (provisioningFile) throw new ConfigError('map_provisioning_file', 'cannot be combined with cloud provisioning');
    return { provisioningFile: null, mowerId: mowerId || null };
  }
  if (!provisioningFile) {
    if (mowerId) throw new ConfigError('map_mower_id', 'requires map_provisioning_file');
    return null;
  }
  if (!isAbsolute(provisioningFile) || provisioningFile.includes('\0'))
    throw new ConfigError('map_provisioning_file', 'must be an absolute path');
  return { provisioningFile, mowerId: mowerId || null };
}

/**
 * The control opt-in. The stop route is required in the operator's own words, as the library
 * requires it, so nobody enables physical control without stating how the mower is stopped.
 * The read-back and two LAN steps must fit the integration's command timeout, otherwise a
 * confirmation the bridge still receives is reported as uncertain.
 */
function control(values: OptionValues, localTimeoutMs: number): ControlConfig {
  const stopRoute = (text(values, 'control_stop_route') ?? '').trim();
  if (!stopRoute) throw new ConfigError('control_stop_route', `is required in ${OPERATING_MODE_CONTROL} mode`);
  if (!/^[\x20-\x7e]{1,200}$/.test(stopRoute))
    throw new ConfigError('control_stop_route', 'must be 1 to 200 printable ASCII characters');
  const maxStateAgeMs = integer(values, 'control_max_state_age_ms', DEFAULT_CONTROL_MAX_STATE_AGE_MS, 1000, 300_000);
  const readBackMs = integer(values, 'control_read_back_ms', DEFAULT_CONTROL_READ_BACK_MS, 1000, 60_000);
  if (2 * localTimeoutMs + readBackMs >= COMMAND_TIMEOUT_BUDGET_MS)
    throw new ConfigError(
      'control_read_back_ms',
      `plus twice local_timeout_ms must stay below ${COMMAND_TIMEOUT_BUDGET_MS}, the integration's command timeout (read-back ${readBackMs}, local_timeout_ms ${localTimeoutMs})`,
    );
  return { stopRoute, maxStateAgeMs, readBackMs };
}

/** Parses the JSON options file. Unknown keys and non-scalar values are rejected. */
export function parseOptions(source: string): OptionValues {
  if (Buffer.byteLength(source, 'utf8') > MAX_OPTIONS_FILE_BYTES)
    throw new ConfigError('options_file', 'is too large');
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new ConfigError('options_file', 'is not valid JSON');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
    throw new ConfigError('options_file', 'must contain a JSON object');
  const values: OptionValues = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (!OPTION_KEYS.includes(key as OptionKey)) throw new ConfigError('options_file', `has unknown key ${key}`);
    if (value === null) continue;
    if (key === 'hosts') {
      if (typeof value === 'string') {
        values.hosts = value;
        continue;
      }
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ConfigError(key, 'must be a string or an object of id to host');
      const entries = Object.entries(value as Record<string, unknown>);
      for (const [, target] of entries) if (typeof target !== 'string') throw new ConfigError(key, 'must map every id to a host string');
      values.hosts = Object.fromEntries(entries as [string, string][]);
      continue;
    }
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isInteger(value)))
      throw new ConfigError(key, 'must be a string or an integer');
    values[key as Exclude<OptionKey, 'hosts'>] = value;
  }
  return values;
}

function fromEnvironment(env: Environment): OptionValues {
  const values: OptionValues = {};
  for (const key of OPTION_KEYS) {
    const value = env[ENV[key]];
    if (value !== undefined) values[key] = value;
  }
  return values;
}

/**
 * Loads the configuration from the optional JSON options file and the environment.
 * Environment values override file values. Every rule is checked before anything starts.
 */
export async function loadConfig(
  env: Environment,
  io: { readFile: (path: string) => Promise<string> } = { readFile: (path) => readFile(path, 'utf8') },
): Promise<BridgeConfig> {
  let fileValues: OptionValues = {};
  const optionsFile = env[ENV.options_file];
  if (optionsFile) {
    let source: string;
    try {
      source = await io.readFile(optionsFile);
    } catch {
      throw new ConfigError('options_file', 'could not be read');
    }
    fileValues = parseOptions(source);
  }
  return resolveConfig({ ...fileValues, ...fromEnvironment(env) });
}

/** Non-secret summary for startup logging. Credentials and the token are deliberately absent. */
export function describeConfig(config: BridgeConfig): Record<string, string | number> {
  return {
    port: config.port,
    bind_address: config.bindAddress,
    data_dir: config.dataDir,
    operating_mode: config.operatingMode,
    settings_mode: config.settingsMode,
    country: config.credentials.country,
    cloud_timeout_ms: config.cloudTimeoutMs,
    local_timeout_ms: config.localTimeoutMs,
    configured_hosts: Object.keys(config.hosts).length + (config.host ? 1 : 0),
    maps: config.maps ? 'enabled' : 'disabled',
    ...(config.control
      ? { control_max_state_age_ms: config.control.maxStateAgeMs, control_read_back_ms: config.control.readBackMs }
      : {}),
  };
}
