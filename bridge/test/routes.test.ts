import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  E15_TELEMETRY_DEFINITIONS,
  EufyError,
  decodeMowerTelemetry,
  type AuthAnswer,
  type AuthState,
  type MowerAdapter,
  type MowerCommandEnd,
  type MowerCommandKind,
  type MowerCommandOutcome,
  type MowerCommandRequest,
  type MowerDevice,
  type MowerDpSchemaEntry,
  type MowerLocalSession,
  type MowerLocalSessionEnd,
  type MowerLocalSessionOptions,
  type MowerSettingOutcome,
  type MowerSettingRequest,
  type MowerTelemetry,
  type MowerWorkParameterOutcome,
  type MowerWorkParameterRequest,
} from '@keesmod/eufy-mega-client';
import {
  MowerBridge,
  type BridgeDependencies,
  type BridgeState,
  type DiscoveryDocument,
  type MowerCommandDocument,
  type MowerSettingDocument,
  type MowerStateDocument,
  type MowerWorkParameterDocument,
  type OpenLocalSession,
  type WorkParametersDocument,
} from '../src/bridge.ts';
import type { BridgeConfig, ControlConfig } from '../src/config.ts';
import { MOWERS_PATH, STATE_PATH } from '../src/server.ts';
import { TOKEN, assertNoSecrets, baselineHandles, call, settledHandles, temporaryDirectory, testConfig, type Reply } from './helpers.ts';

const ID_A = 'a'.repeat(64);
const ID_B = 'b'.repeat(64);
const HOST_A = '192.0.2.10';
const HOST_B = 'mower-b.lan';
const T0 = Date.parse('2026-09-19T12:00:00Z');
/** Synthetic opt-in. The stop route is the operator's words and is never served. */
const CONTROL: ControlConfig = { stopRoute: 'PRIVATE-STOP-ROUTE pause then the app', maxStateAgeMs: 30_000, readBackMs: 20_000 };
const CONTROL_MODE: Partial<BridgeConfig> = { operatingMode: 'control', control: CONTROL };

function device(id: string): MowerDevice {
  return { id, kind: 'mower', model: 'E15', productCode: 'T2880' };
}

/**
 * Authenticates and discovers without any network. It has no private binding, like any custom
 * adapter. Setting `connected` to false stands in for the end of the library's session reuse window.
 */
class DiscoveringAdapter implements MowerAdapter {
  connected = false;
  connects = 0;
  connectFailWith: string | null = null;
  discoveries = 0;
  devices: MowerDevice[] = [device(ID_A)];
  failWith: string | null = null;
  waitForAbort = false;
  /**
   * The library's internal cloud reading of DP 155, present only when a test sets it. Without it
   * the library reports the capability as unavailable, like for any custom adapter.
   */
  readCloudWorkParameters?: (id: string, signal: AbortSignal) => Promise<{ observedAt: string; value: string | null | undefined }>;
  cloudStatusValue: string | null | undefined;
  cloudChargerValue: string | null | undefined;

  async readCloudState(id: string, signal: AbortSignal) {
    if (!this.readCloudWorkParameters) throw new EufyError('mower_protocol_unavailable');
    const read = await this.readCloudWorkParameters(id, signal);
    return { observedAt: read.observedAt, statusValue: this.cloudStatusValue, chargerValue: this.cloudChargerValue, workParametersValue: read.value };
  }

  async connect(_answer: AuthAnswer | undefined, _signal: AbortSignal): Promise<AuthState> {
    this.connects += 1;
    if (this.connectFailWith) throw new EufyError(this.connectFailWith);
    this.connected = true;
    return { state: 'connected' };
  }

  async shutdown(): Promise<void> {
    this.connected = false;
  }

  async discover(signal: AbortSignal): Promise<MowerDevice[]> {
    this.discoveries += 1;
    if (this.waitForAbort)
      await new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(new EufyError('request_aborted')), { once: true }));
    if (this.failWith) throw new EufyError(this.failWith);
    return this.devices.map((entry) => ({ ...entry }));
  }
}

/** The three confirmed DP 107 definitions name this data point, so the library lists it once per definition. */
const STATUS_DP = ['107', '107', '107', '107'];

/**
 * One synthetic DP 107 payload: varint records derived from the library's confirmed field
 * definitions, not from any capture. Field numbers map to wire type 0 tags.
 */
function wirePayload(fields: Record<number, number>): string {
  const bytes: number[] = [];
  for (const [number, value] of Object.entries(fields)) bytes.push(Number(number) << 3, value);
  return Buffer.from(bytes).toString('base64');
}

/**
 * Real library decoding of a synthetic snapshot, so the route serves exactly what the pinned
 * release reports. `robotStatus` is the DP 107 payload, absent by default. DP 155 stands in for
 * a private raw data point that must never reach a response.
 */
function telemetry(observedAt: string, battery = 85, robotStatus?: string | number, extra: Record<string, string | number | boolean> = {}): MowerTelemetry {
  const dps: Record<string, string | number | boolean> = { '8': battery, '134': 'Wifi', '109': 70, '155': 'PRIVATE-BLOB', ...extra };
  if (robotStatus !== undefined) dps['107'] = robotStatus;
  return decodeMowerTelemetry({ source: 'local-tuya-3.5', observedAt, dps });
}

interface SessionLog {
  opened: { id: string; options: MowerLocalSessionOptions }[];
  queries: number;
  commands: MowerCommandRequest[];
  settings: MowerSettingRequest[];
  workParameters: MowerWorkParameterRequest[];
  disconnects: number;
  lastConnected: () => boolean;
}

type CommandAnswer = (request: MowerCommandRequest, signal: AbortSignal) => Promise<MowerCommandOutcome>;
type SettingAnswer = (request: MowerSettingRequest, signal: AbortSignal) => Promise<MowerSettingOutcome>;
type WorkParameterAnswer = (request: MowerWorkParameterRequest, signal: AbortSignal) => Promise<MowerWorkParameterOutcome>;

/**
 * Synthetic command outcome in the library's shape. The `before` snapshot and the reports carry a
 * private raw data point that must never reach a response.
 */
function outcome(kind: MowerCommandKind, end: MowerCommandEnd, at: string): MowerCommandOutcome {
  const write =
    kind === 'start' || kind === 'stop'
      ? { dp: '1', code: 'switch_go', value: kind === 'start' }
      : { dp: '2', code: 'pause', value: kind === 'pause' };
  const snapshot = { source: 'local-tuya-3.5' as const, observedAt: at, dps: { '1': false, '118': 100, '155': 'PRIVATE-BLOB' } };
  const base = { command: kind, write, before: snapshot, sentAt: at, reply: { observedAt: at, returnCodeZero: true, rejected: false } };
  if (end === 'reflected' && kind === 'stop') {
    // The library reflects a stop through the map-saving DP 107 payload, not through an activity.
    return {
      ...base,
      stage: 'reflected',
      end,
      acknowledgement: { observedAt: at, sequence: 11, dp: write.dp },
      payload: { observedAt: at, sequence: 12, name: 'map_saving' },
      reports: [
        { ...snapshot, kind: 'device-report', sequence: 11, dps: { [write.dp]: write.value } },
        { ...snapshot, kind: 'device-report', sequence: 12, dps: { '107': 'PRIVATE-BLOB' } },
      ],
    };
  }
  if (end === 'reflected') {
    const activity = kind === 'pause' ? ('paused' as const) : ('mowing' as const);
    return {
      ...base,
      stage: 'reflected',
      end,
      acknowledgement: { observedAt: at, sequence: 11, dp: write.dp },
      activity: { observedAt: at, sequence: 12, value: activity },
      reports: [
        { ...snapshot, kind: 'device-report', sequence: 11, dps: { [write.dp]: write.value } },
        { ...snapshot, kind: 'device-report', sequence: 12, dps: { '107': 'PRIVATE-BLOB' } },
      ],
    };
  }
  if (end === 'rejected') return { ...base, stage: 'sent', end, reply: { observedAt: at, returnCodeZero: false, rejected: true }, reports: [] };
  return { ...base, stage: 'sent', end, reports: [] };
}

/**
 * Synthetic LAN session. `answer` decides what one query returns or throws, `command` what one
 * command resolves, `extra.setting` what one setting write resolves and `extra.schema` the
 * declarations the session exposes.
 */
function sessions(
  log: SessionLog,
  answer: (signal: AbortSignal) => Promise<MowerTelemetry>,
  openFailure?: () => string | null,
  command?: CommandAnswer,
  extra: { setting?: SettingAnswer; workParameter?: WorkParameterAnswer; schema?: MowerDpSchemaEntry[] } = {},
): OpenLocalSession {
  return async (id, options, signal) => {
    const failure = openFailure?.();
    if (failure) throw new EufyError(failure);
    log.opened.push({ id, options });
    let connected = true;
    let end!: (value: MowerLocalSessionEnd) => void;
    const closed = new Promise<MowerLocalSessionEnd>((resolve) => {
      end = resolve;
    });
    log.lastConnected = () => connected;
    const session: MowerLocalSession = {
      get connected() {
        return connected;
      },
      closed,
      commandsEnabled: command !== undefined,
      settingsEnabled: extra.setting !== undefined,
      schema: extra.schema,
      queryStatus: async () => {
        throw new Error('not used by the bridge');
      },
      querySettings: async () => {
        throw new Error('not used by the bridge');
      },
      setSetting: async (request, settingSignal) => {
        log.settings.push({ ...request });
        if (!extra.setting) throw new EufyError('mower_settings_disabled');
        return extra.setting(request, settingSignal ?? signal);
      },
      setWorkParameter: async (request, parameterSignal) => {
        log.workParameters.push({ ...request });
        if (!extra.workParameter) throw new EufyError('mower_settings_disabled');
        return extra.workParameter(request, parameterSignal ?? signal);
      },
      sendCommand: async (request, commandSignal) => {
        // Only the class: the progress callback is the bridge's own and checked where it matters.
        log.commands.push({ kind: request.kind });
        if (!command) throw new EufyError('mower_commands_disabled');
        return command(request, commandSignal ?? signal);
      },
      queryTelemetry: async (querySignal) => {
        log.queries += 1;
        return answer(querySignal ?? signal);
      },
      receiveReport: async () => {
        throw new Error('not used by the bridge');
      },
      disconnect: async () => {
        if (!connected) return;
        connected = false;
        log.disconnects += 1;
        end('disconnected');
      },
    };
    return session;
  };
}

function sessionLog(): SessionLog {
  return { opened: [], queries: 0, commands: [], settings: [], workParameters: [], disconnects: 0, lastConnected: () => false };
}

interface Fixture {
  bridge: MowerBridge;
  adapter: DiscoveringAdapter;
  clock: { now: number };
  base: string;
  get: (path: string) => Promise<Reply>;
  post: (path: string) => Promise<Reply>;
}

async function fixture(t: TestContext, config: Partial<BridgeConfig> = {}, dependencies: Omit<BridgeDependencies, 'adapter' | 'now'> = {}): Promise<Fixture> {
  const directory = await temporaryDirectory();
  t.after(directory.remove);
  const adapter = new DiscoveringAdapter();
  const clock = { now: T0 };
  const bridge = new MowerBridge(testConfig(directory.path, config), {
    adapter: () => adapter,
    now: () => clock.now,
    discoveryCacheMs: 5_000,
    discoveryIntervalMs: 1_000,
    ...dependencies,
  });
  t.after(() => bridge.stop().catch(() => {}));
  await bridge.start();
  const address = bridge.address;
  assert.ok(address);
  const base = `http://127.0.0.1:${address.port}`;
  return { bridge, adapter, clock, base, get: (path) => call(base, path, { token: TOKEN }), post: (path) => call(base, path, { token: TOKEN, method: 'POST' }) };
}

const commandPath = (id: string, kind: string) => `${MOWERS_PATH}/${id}/commands/${kind}`;
const settingPath = (id: string, key: string, value?: string) =>
  `${MOWERS_PATH}/${id}/settings/${key}${value === undefined ? '' : `?value=${encodeURIComponent(value)}`}`;
const SETTINGS_WRITE: Partial<BridgeConfig> = { settingsMode: 'write' };

/** The values the pinned library writes, from its own table. */
const MOW_SPEEDS = ['low', 'medium', 'adaptive_high'];
const BLADE_SPEEDS = ['low', 'medium', 'high'];
/** The work parameters of a state answer while the adapter has no cloud reading, like any custom adapter. */
const UNAVAILABLE_WORK_PARAMETERS: WorkParametersDocument = {
  state: 'unavailable',
  source: null,
  observed_at: null,
  error: 'mower_protocol_unavailable',
  mow_speed: { value: null, writable: false, options: MOW_SPEEDS },
  blade_speed: { value: null, writable: false, options: BLADE_SPEEDS },
  edge_distance: null,
  mow_spacing: null,
  direction: null,
};

/** Every setting as the library reports it for a snapshot without the setting points. */
const MISSING_SETTINGS = {
  mow_height: { state: 'missing' },
  volume: { state: 'missing' },
  smart_no_go_zones: { state: 'missing' },
  sparse_lawn_optimization: { state: 'missing' },
  rain_auto_return: { state: 'missing' },
  child_lock: { state: 'missing' },
  bird_view_capture: { state: 'missing' },
};
/** Synthetic setting values on the data points the library documents. */
const SETTING_DPS = { '110': 40, '26': 20, '132': true, '141': false, '101': true, '47': true, '133': false };
/** Synthetic declarations in the library's parsed shape, as documented in its settings contract. */
const SETTING_SCHEMA: MowerDpSchemaEntry[] = [
  { id: '110', code: 'mow_height', mode: 'rw', type: 'value', min: 25, max: 75, scale: 0, step: 1, unit: 'mm' },
  { id: '26', code: 'volume_set', mode: 'rw', type: 'value', min: 0, max: 100, scale: 0, step: 1, unit: '%' },
  { id: '132', code: 'enable_smart_forbid_zone', mode: 'rw', type: 'bool' },
  { id: '141', code: 'sparse_lawn_optimization', mode: 'rw', type: 'bool' },
  { id: '101', code: 'rain_auto_return', mode: 'rw', type: 'bool' },
  { id: '47', code: 'child_lock', mode: 'rw', type: 'bool' },
  { id: '133', code: 'enable_bird_view_capture', mode: 'rw', type: 'bool' },
];
const SETTING_WRITES: Record<string, { dp: string; code: string }> = {
  mowHeight: { dp: '110', code: 'mow_height' },
  volume: { dp: '26', code: 'volume_set' },
  smartNoGoZones: { dp: '132', code: 'enable_smart_forbid_zone' },
  sparseLawnOptimization: { dp: '141', code: 'sparse_lawn_optimization' },
};

/**
 * Synthetic setting outcome in the library's shape. The `before` snapshot and the reports carry a
 * private raw data point that must never reach a response.
 */
function settingOutcome(request: MowerSettingRequest, end: MowerSettingOutcome['end'], at: string, previous: boolean | number, other?: unknown): MowerSettingOutcome {
  const write = { ...SETTING_WRITES[request.name]!, value: request.value };
  const snapshot = { source: 'local-tuya-3.5' as const, observedAt: at, dps: { [write.dp]: previous, '118': 100, '155': 'PRIVATE-BLOB' } };
  const base = { setting: request.name, write, before: snapshot, previous, sentAt: at, reply: { observedAt: at, returnCodeZero: true, rejected: false } };
  const report = (sequence: number, value: unknown) => ({ ...snapshot, kind: 'device-report' as const, sequence, dps: { [write.dp]: value as boolean, '155': 'PRIVATE-BLOB' } });
  const otherField = other === undefined ? {} : { other: { observedAt: at, sequence: 20, value: other as boolean } };
  if (end === 'reflected')
    return {
      ...base,
      ...otherField,
      stage: 'reflected',
      end,
      reflection: { observedAt: at, sequence: 21, value: request.value },
      reports: [...(other === undefined ? [] : [report(20, other)]), report(21, request.value)],
    };
  if (end === 'rejected') return { ...base, stage: 'sent', end, reply: { observedAt: at, returnCodeZero: false, rejected: true }, reports: [] };
  return { ...base, ...otherField, stage: 'sent', end, reports: other === undefined ? [] : [report(20, other)] };
}

test('discovery needs a connected module, is cached, spaced and keeps an older list after a failed refresh', async (t) => {
  const f = await fixture(t);
  const refused = await f.get(MOWERS_PATH);
  assert.equal(refused.status, 503);
  assert.deepEqual(refused.json, { error: 'authentication_required' });
  assert.equal(f.adapter.discoveries, 0, 'the library refuses discovery before authentication');
  assert.deepEqual((await f.get(STATE_PATH)).json && ((await f.get(STATE_PATH)).json as { mowers: unknown }).mowers, { count: null, discovered_at: null, error: 'authentication_required' });
  f.clock.now += 100;
  assert.equal((await f.bridge.connect()).state, 'connected');
  const first = await f.get(MOWERS_PATH);
  assert.equal(first.status, 200, 'a fresh session discovers at once, the failed attempt does not delay it');
  assertNoSecrets(first.text);
  assert.deepEqual(first.json, {
    contract: 1,
    discovered_at: new Date(f.clock.now).toISOString(),
    fresh: true,
    error: null,
    mowers: [{ id: ID_A, kind: 'mower', model: 'E15', productCode: 'T2880', state_available: false }],
  });
  assert.equal(f.adapter.discoveries, 1);
  f.clock.now += 4_000;
  assert.equal((await f.get(MOWERS_PATH)).status, 200);
  assert.equal(f.adapter.discoveries, 1, 'a list younger than the cache age is served without a request to the cloud');
  f.clock.now += 1_000;
  assert.equal((await f.get(MOWERS_PATH)).status, 200);
  assert.equal(f.adapter.discoveries, 2, 'an older list is refreshed once');
  f.adapter.failWith = 'mower_request_failed';
  f.clock.now += 5_000;
  const stale = await f.get(MOWERS_PATH);
  assert.equal(stale.status, 200);
  const staleDocument = stale.json as DiscoveryDocument;
  assert.equal(staleDocument.fresh, false);
  assert.equal(staleDocument.error, 'mower_request_failed');
  assert.equal(staleDocument.mowers.length, 1, 'the older list stays available');
  assert.equal(f.adapter.discoveries, 3);
  f.clock.now += 500;
  await f.get(MOWERS_PATH);
  assert.equal(f.adapter.discoveries, 3, 'attempts are spaced by the interval');
  f.clock.now += 500;
  await f.get(MOWERS_PATH);
  assert.equal(f.adapter.discoveries, 4);
  const state = (await f.get(STATE_PATH)).json as { mowers: unknown; routes: unknown };
  assert.deepEqual(state.mowers, { count: 1, discovered_at: new Date(T0 + 5_100).toISOString(), error: 'mower_request_failed' });
  assert.deepEqual(state.routes, { discovery: true, state: true, control: false, maps: false, settings: false });
  f.adapter.failWith = null;
  f.clock.now += 1_000;
  assert.equal(((await f.get(MOWERS_PATH)).json as DiscoveryDocument).fresh, true);
});

test('a discovery that reports no list at all is a 503 with the failure code and a later timeout is bounded', async (t) => {
  const f = await fixture(t, {}, { discoveryTimeoutMs: 50 });
  await f.bridge.connect();
  f.adapter.failWith = 'mower_region_unsupported';
  const failed = await f.get(MOWERS_PATH);
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.json, { error: 'mower_region_unsupported' });
  f.adapter.failWith = null;
  f.adapter.waitForAbort = true;
  f.clock.now += 1_000;
  const timedOut = await f.get(MOWERS_PATH);
  assert.equal(timedOut.status, 503);
  assert.deepEqual(timedOut.json, { error: 'request_timeout' });
});

test('the state route validates the id, needs discovery and a configured host for that id', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, {}, { openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())) });
  await f.bridge.connect();
  const invalid = await f.get(`${MOWERS_PATH}/not-a-mower-id/state`);
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: 'invalid_mower_id' });
  const unknown = await f.get(`${MOWERS_PATH}/${ID_B}/state`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: 'unknown_mower' });
  assert.equal(f.adapter.discoveries, 1, 'the state request ran the first discovery itself');
  const unconfigured = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(unconfigured.status, 503);
  assert.deepEqual(unconfigured.json, { error: 'mower_host_unconfigured' });
  assert.equal(log.opened.length, 0, 'no LAN session is opened without a host');
});

test('the single host applies only to a sole mower while the hosts map is exact', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A, hosts: { [ID_B]: HOST_B } }, { openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())) });
  f.adapter.devices = [device(ID_A), device(ID_B)];
  await f.bridge.connect();
  const list = (await f.get(MOWERS_PATH)).json as DiscoveryDocument;
  assert.deepEqual(
    list.mowers.map((mower) => [mower.id, mower.state_available]),
    [
      [ID_A, false],
      [ID_B, true],
    ],
  );
  assert.deepEqual((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json, { error: 'mower_host_unconfigured' });
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_B}/state`)).status, 200);
  assert.deepEqual(log.opened, [{ id: ID_B, options: { host: HOST_B, timeoutMs: 10_000 } }]);
});

test('the state route serves the four typed fields with freshness, closes the session and joins concurrent queries', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  const observedAt = new Date(T0 - 1_500).toISOString();
  const f = await fixture(t, { host: HOST_A, localTimeoutMs: 7_000 }, {
    openLocalSession: sessions(log, async () => {
      // A real query takes time on the LAN, so the second request arrives while the first is in flight.
      await new Promise((resolve) => setTimeout(resolve, 40));
      return telemetry(observedAt);
    }),
  });
  await f.bridge.connect();
  const [one, two] = await Promise.all([f.get(`${MOWERS_PATH}/${ID_A}/state`), f.get(`${MOWERS_PATH}/${ID_A}/state`)]);
  assert.equal(one.status, 200);
  assert.equal(two.status, 200);
  assert.deepEqual(one.json, two.json);
  assert.equal(log.opened.length, 1, 'concurrent requests share one LAN session');
  assert.equal(log.queries, 1);
  assert.equal(log.disconnects, 1);
  assert.equal(log.lastConnected(), false, 'the session is closed after the query');
  assert.deepEqual(log.opened[0], { id: ID_A, options: { host: HOST_A, timeoutMs: 7_000 } });
  assertNoSecrets(one.text);
  assert.ok(!one.text.includes(HOST_A), 'the LAN host is never served');
  assert.ok(!one.text.includes('"dps"') && !one.text.includes('"fields"') && !one.text.includes('155'), 'raw data points are absent');
  assert.deepEqual(one.json, {
    contract: 1,
    id: ID_A,
    source: 'local-tuya-3.5',
    age_ms: 1_500,
    stale: false,
    error: null,
    observed_at: observedAt,
    status: { state: 'missing', dp: STATUS_DP },
    battery: { state: 'reported', value: { percent: 85 }, dp: ['8'], source: 'local-tuya-3.5', observedAt },
    progress: { state: 'unconfirmed' },
    network: { state: 'reported', value: { kind: 'wifi', signalPercent: 70 }, dp: ['134', '109'], source: 'local-tuya-3.5', observedAt },
    settings: MISSING_SETTINGS,
    command: null,
    work_parameters: UNAVAILABLE_WORK_PARAMETERS,
    cloud_status: { source: 'cloud', observed_at: null, age_ms: null, stale: true, error: 'mower_protocol_unavailable', status: { state: 'unavailable' }, charger: { state: 'unavailable' } },
  });
  const list = (await f.get(MOWERS_PATH)).json as DiscoveryDocument;
  assert.equal(list.mowers[0]?.state_available, true);
  const third = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(log.opened.length, 2, 'every later request opens its own bounded session');
  assert.equal((third.json as MowerStateDocument).stale, false);
  await f.bridge.stop();
  assert.deepEqual(await settledHandles(handles), handles);
});

test('the pinned release confirms the three DP 107 wire activities and the mission status, and no other status definition', () => {
  const status = E15_TELEMETRY_DEFINITIONS.filter((definition) => definition.field === 'status');
  assert.deepEqual(
    status.map((definition) => [definition.dp, definition.level, definition.decode.kind === 'wire' ? definition.decode.match : null, definition.decode.kind === 'wire' ? definition.decode.activity : null]),
    [
      ['107', 'confirmed', { 1: 2, 3: 1 }, 'mowing'],
      ['107', 'confirmed', { 1: 2, 3: 2 }, 'paused'],
      ['107', 'confirmed', { 1: 1, 3: 1 }, 'returning'],
      ['107', 'confirmed', null, null],
    ],
  );
  // Library 0.22.0 reads DP 107 as the mower's mission status: every mowing mission, the Box,
  // zone and scheduled tasks included, and the recharge mission.
  const missionStatus = status[3]!.decode;
  assert.equal(missionStatus.kind, 'mission_status');
  if (missionStatus.kind === 'mission_status') {
    assert.deepEqual(missionStatus.mowing, [2, 4, 5, 7, 8, 9, 10, 16, 17, 18, 22]);
    assert.deepEqual(missionStatus.returning, [1]);
  }
  assert.ok(E15_TELEMETRY_DEFINITIONS.every((definition) => definition.field !== 'progress'), 'mowing progress stays unconfirmed');
});

test('the state route serves the confirmed activity with its observation time and keeps missing and invalid explicit', async (t) => {
  const log = sessionLog();
  const observedAt = new Date(T0 - 250).toISOString();
  let robotStatus: string | number | undefined;
  const f = await fixture(t, { host: HOST_A }, { openLocalSession: sessions(log, async () => telemetry(observedAt, 85, robotStatus)) });
  await f.bridge.connect();
  const status = async () => {
    const reply = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
    assert.equal(reply.status, 200);
    assertNoSecrets(reply.text);
    assert.ok(!reply.text.includes('"dps"') && !reply.text.includes('"fields"') && !reply.text.includes('PRIVATE-BLOB'), 'raw data points are absent');
    if (typeof robotStatus === 'string' && robotStatus) assert.ok(!reply.text.includes(robotStatus), 'the raw DP 107 payload is never served');
    const document = reply.json as MowerStateDocument;
    assert.equal(document.stale, false);
    assert.equal(document.error, null);
    assert.equal(document.observed_at, observedAt);
    assert.equal(document.age_ms, 250);
    return document.status;
  };
  // Confirmed payloads: fields 1 and 3 as recorded in the library's E15 registry.
  for (const [fields, activity] of [
    [{ 1: 2, 3: 1 }, 'mowing'],
    [{ 1: 2, 3: 2 }, 'paused'],
    [{ 1: 1, 3: 1 }, 'returning'],
  ] as const) {
    robotStatus = wirePayload(fields);
    assert.deepEqual(await status(), { state: 'reported', value: activity, dp: STATUS_DP, source: 'local-tuya-3.5', observedAt }, activity);
  }
  // Absent DP 107 is missing, never an activity.
  robotStatus = undefined;
  assert.deepEqual(await status(), { state: 'missing', dp: STATUS_DP });
  // Since library 0.22.0 the mission status reads the Box task and the idle message, the
  // default payload, hibernation and the saving-data flag included.
  for (const [name, payload, activity] of [
    ['a Box task', wirePayload({ 1: 17, 3: 1 }), 'mowing'],
    ['a paused zone task', wirePayload({ 1: 10, 3: 2 }), 'paused'],
    ['default empty', '', 'idle'],
    ['default zero byte', Buffer.from([0]).toString('base64'), 'idle'],
    ['hibernation', wirePayload({ 4: 2 }), 'idle'],
    ['field 6', wirePayload({ 6: 1 }), 'idle'],
  ] as const) {
    robotStatus = payload;
    assert.deepEqual(await status(), { state: 'reported', value: activity, dp: STATUS_DP, source: 'local-tuya-3.5', observedAt }, name);
  }
  // Withheld shapes are invalid for that report: map-saving, transitional, malformed and wrongly typed.
  for (const [name, payload] of [
    ['map saving', wirePayload({ 2: 5, 3: 1 })],
    ['transitional', wirePayload({ 1: 2 })],
    ['malformed', 'not base64!'],
    ['not a string', 7],
  ] as const) {
    robotStatus = payload;
    assert.deepEqual(await status(), { state: 'invalid', dp: STATUS_DP }, name);
  }
  assert.equal(log.opened.length, 14, 'every request ran its own bounded query');
  // A later failure serves the last activity as stale with its original observation time. Age never changes it.
  robotStatus = wirePayload({ 1: 2, 3: 1 });
  await status();
  robotStatus = 'not base64!';
  f.clock.now += 3_600_000;
  const aged = (await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument;
  assert.deepEqual(aged.status, { state: 'invalid', dp: STATUS_DP }, 'a fresh invalid report replaces the earlier activity');
  assert.equal(aged.stale, false);
  assert.equal(aged.age_ms, 3_600_250);
});

test('a failed query serves the last good result as stale with the failure code, otherwise a 503', async (t) => {
  const log = sessionLog();
  let openFailure: string | null = null;
  let queryFailure: Error | null = null;
  const observedAt = new Date(T0).toISOString();
  const f = await fixture(
    t,
    { hosts: { [ID_A]: HOST_A, [ID_B]: HOST_B } },
    {
      openLocalSession: sessions(
        log,
        async () => {
          if (queryFailure) throw queryFailure;
          return telemetry(observedAt);
        },
        () => openFailure,
      ),
    },
  );
  f.adapter.devices = [device(ID_A), device(ID_B)];
  await f.bridge.connect();
  const good = (await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument;
  assert.equal(good.stale, false);
  openFailure = 'mower_local_unreachable';
  f.clock.now += 30_000;
  const stale = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(stale.status, 200);
  const staleDocument = stale.json as MowerStateDocument;
  assert.equal(staleDocument.stale, true);
  assert.equal(staleDocument.error, 'mower_local_unreachable');
  assert.equal(staleDocument.age_ms, 30_000);
  assert.deepEqual(staleDocument.battery, good.battery);
  assert.equal(staleDocument.observed_at, observedAt, 'the stale document keeps the original observation time');
  const never = await f.get(`${MOWERS_PATH}/${ID_B}/state`);
  assert.equal(never.status, 503);
  assert.deepEqual(never.json, { error: 'mower_local_unreachable' });
  openFailure = null;
  queryFailure = new EufyError('mower_local_protocol_error');
  const opened = log.opened.length;
  const broken = await f.get(`${MOWERS_PATH}/${ID_B}/state`);
  assert.equal(broken.status, 503);
  assert.deepEqual(broken.json, { error: 'mower_local_protocol_error' });
  assert.equal(log.opened.length, opened + 1);
  assert.equal(log.disconnects, opened + 1, 'a failed query still closes its session');
  queryFailure = new TypeError('unexpected detail');
  const unexpected = await f.get(`${MOWERS_PATH}/${ID_B}/state`);
  assert.equal(unexpected.status, 503);
  assert.deepEqual(unexpected.json, { error: 'internal_error' });
  assert.ok(!unexpected.text.includes('unexpected detail'));
});

/** LAN sessions that need the library's cloud session, like `openLocalSession` does. */
function sessionsNeedingCloud(log: SessionLog, f: () => Fixture, command?: CommandAnswer): OpenLocalSession {
  return sessions(
    log,
    async () => telemetry(new Date(f().clock.now).toISOString()),
    () => (f().adapter.connected ? null : 'authentication_required'),
    command,
  );
}

test('a lapsed cloud session is renewed by the next route, which discovers again before its LAN session', async (t) => {
  const log = sessionLog();
  const lines: string[] = [];
  let f!: Fixture;
  f = await fixture(t, { host: HOST_A }, { openLocalSession: sessionsNeedingCloud(log, () => f), log: (level, message) => lines.push(`${level} ${message}`) });
  await f.bridge.connect();
  const statePath = `${MOWERS_PATH}/${ID_A}/state`;
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).stale, false);
  assert.equal(f.adapter.connects, 1);
  assert.equal(f.adapter.discoveries, 1);
  // The library's reuse window ends: the module reports disconnected and holds no binding.
  f.adapter.connected = false;
  f.clock.now += 1_000;
  const lapsed = (await f.get(STATE_PATH)).json as BridgeState;
  assert.deepEqual(lapsed.auth, { state: 'disconnected', last_error: null, attempted_at: new Date(T0).toISOString() }, 'the state document follows the library, not the earlier attempt');
  assert.equal(lapsed.client.connected, false);
  const renewed = await f.get(statePath);
  assert.equal(renewed.status, 200);
  const document = renewed.json as MowerStateDocument;
  assert.equal(document.stale, false, 'the route renewed the session instead of failing');
  assert.equal(document.error, null);
  assert.equal(f.adapter.connects, 2, 'one renewal');
  assert.equal(f.adapter.discoveries, 2, 'discovery ran again for the new bindings although the list was younger than the cache age');
  assert.deepEqual(lines, ['info mower cloud session renewed']);
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.deepEqual(state.auth, { state: 'connected', last_error: null, attempted_at: new Date(T0 + 1_000).toISOString() });
  assertNoSecrets(JSON.stringify(state) + lines.join('\n'));
  f.clock.now += 1_000;
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).stale, false);
  assert.equal(f.adapter.connects, 2, 'a live session is not renewed');
  assert.equal(f.adapter.discoveries, 2, 'fresh bindings are not discovered again');
});

test('a failed renewal is spaced by the re-authentication interval and a refused sign-in is never repeated', async (t) => {
  const log = sessionLog();
  const lines: string[] = [];
  let f!: Fixture;
  f = await fixture(t, { host: HOST_A }, { openLocalSession: sessionsNeedingCloud(log, () => f), reauthIntervalMs: 60_000, log: (level, message) => lines.push(`${level} ${message}`) });
  const statePath = `${MOWERS_PATH}/${ID_A}/state`;
  assert.equal((await f.get(statePath)).status, 503, 'before the explicit startup attempt no route signs in');
  assert.equal(f.adapter.connects, 0);
  await f.bridge.connect();
  await f.get(statePath);
  f.adapter.connected = false;
  f.adapter.connectFailWith = 'mower_request_failed';
  f.clock.now += 1_000;
  const failed = (await f.get(statePath)).json as MowerStateDocument;
  assert.equal(failed.stale, true, 'the last good result is served as stale');
  assert.equal(failed.error, 'authentication_required');
  assert.equal(f.adapter.connects, 2);
  assert.deepEqual(lines, ['warn mower cloud session renewal failed (mower_request_failed)']);
  f.clock.now += 59_000;
  await f.get(statePath);
  assert.equal(f.adapter.connects, 2, 'no attempt within the interval after a failure');
  assert.equal(log.opened.length, 1, 'no LAN session without a cloud session');
  f.adapter.connectFailWith = null;
  f.clock.now += 1_000;
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).stale, false, 'the attempt after the interval renewed the session');
  assert.equal(f.adapter.connects, 3);
  // A refused sign-in needs the operator and is never repeated.
  f.adapter.connected = false;
  f.adapter.connectFailWith = 'authentication_failed';
  f.clock.now += 1_000;
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).error, 'authentication_required');
  assert.equal(f.adapter.connects, 4);
  f.clock.now += 3_600_000;
  await f.get(statePath);
  await f.get(MOWERS_PATH);
  assert.equal(f.adapter.connects, 4, 'no automatic attempt after a refused sign-in');
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.equal(state.auth.state, 'disconnected');
  assert.equal(state.auth.last_error, 'authentication_failed');
});

test('a command after a lapse renews the session and discovers before its single write, and without a session nothing is written', async (t) => {
  const log = sessionLog();
  let f!: Fixture;
  f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessionsNeedingCloud(log, () => f, async (request) => outcome(request.kind, 'reflected', new Date(f.clock.now).toISOString())),
  });
  await f.bridge.connect();
  await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  f.adapter.connected = false;
  f.clock.now += 1_000;
  const started = await f.post(commandPath(ID_A, 'start'));
  assert.equal(started.status, 200);
  assert.equal((started.json as MowerCommandDocument).result, 'confirmed');
  assert.equal(f.adapter.connects, 2, 'the command route renewed the session first');
  assert.equal(f.adapter.discoveries, 2, 'and restored the binding before its LAN session');
  assert.deepEqual(log.commands.map((request) => request.kind), ['start'], 'written once');
  f.adapter.connected = false;
  f.adapter.connectFailWith = 'authentication_failed';
  f.clock.now += 1_000;
  const refused = await f.post(commandPath(ID_A, 'pause'));
  assert.equal(refused.status, 503);
  assert.deepEqual(refused.json, { error: 'authentication_required' });
  assert.deepEqual(log.commands.map((request) => request.kind), ['start'], 'nothing is written without a session');
});

test('the state route serves the running command with its progress and nothing once it ended', async (t) => {
  const log = sessionLog();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const at = new Date(T0).toISOString();
  let f!: Fixture;
  f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessionsNeedingCloud(log, () => f, async (request) => {
      // As on 2026-09-20: the control point at once, `returning` within a second, then the
      // map-saving reflection at the dock arrival about 30 seconds later.
      request.onProgress?.({ kind: 'acknowledged', observedAt: at, sequence: 11, dp: '104' });
      request.onProgress?.({ kind: 'activity', observedAt: at, sequence: 12, value: 'returning' });
      await gate;
      return outcome(request.kind, 'reflected', at);
    }),
  });
  await f.bridge.connect();
  const statePath = `${MOWERS_PATH}/${ID_A}/state`;
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).command, null);
  const stop = f.post(commandPath(ID_A, 'stop'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  const during = (await f.get(statePath)).json as MowerStateDocument;
  assert.deepEqual(during.command, { command: 'stop', acknowledged_at: at, activity: { observed_at: at, sequence: 12, value: 'returning' } });
  assert.deepEqual(during.status, { state: 'missing', dp: STATUS_DP }, 'the typed status stays what the query reported');
  release();
  const answer = await stop;
  assert.equal(answer.status, 200);
  assert.equal((answer.json as MowerCommandDocument).payload?.name, 'map_saving');
  assert.equal(((await f.get(statePath)).json as MowerStateDocument).command, null, 'a finished command is never served');
  assert.deepEqual(log.commands, [{ kind: 'stop' }], 'progress never sends a second command');
});

test('an adapter without the private binding capability reports mower_protocol_unavailable through the library', async (t) => {
  const f = await fixture(t, { host: HOST_A });
  await f.bridge.connect();
  const reply = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(reply.status, 503);
  assert.deepEqual(reply.json, { error: 'mower_protocol_unavailable' });
});

test('shutdown aborts an in-flight query and discovery, answers them and leaves no handles', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, {
    openLocalSession: sessions(log, (signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new EufyError('request_aborted')), { once: true }))),
  });
  await f.bridge.connect();
  await f.get(MOWERS_PATH);
  const pending = f.get(`${MOWERS_PATH}/${ID_A}/state`);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(log.opened.length, 1);
  f.adapter.waitForAbort = true;
  f.clock.now += 10_000;
  const discovering = f.get(MOWERS_PATH);
  await new Promise((resolve) => setTimeout(resolve, 20));
  await f.bridge.stop();
  const aborted = await pending;
  assert.equal(aborted.status, 503);
  assert.deepEqual(aborted.json, { error: 'request_aborted' });
  assert.equal(log.disconnects, 1, 'the aborted session is closed');
  const list = await discovering;
  assert.equal(list.status, 200, 'the older list is still served');
  assert.equal((list.json as DiscoveryDocument).error, 'request_aborted');
  await assert.rejects(f.bridge.discover(), { code: 'bridge_not_running' });
  await assert.rejects(f.bridge.mowerState(ID_A), { code: 'bridge_not_running' });
  assert.deepEqual(await settledHandles(handles), handles);
});

test('observe_only answers every command route with 403 before discovery, the library or a session', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, { openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, async (request) => outcome(request.kind, 'reflected', new Date(T0).toISOString())) });
  await f.bridge.connect();
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.equal(state.operating_mode, 'observe_only');
  assert.deepEqual(state.routes, { discovery: true, state: true, control: false, maps: false, settings: false });
  assert.equal(state.control, null);
  for (const kind of ['start', 'pause', 'resume', 'stop', 'return', 'jump']) {
    const refused = await f.post(commandPath(ID_A, kind));
    assert.equal(refused.status, 403, kind);
    assert.deepEqual(refused.json, { error: 'control_disabled' });
  }
  assert.equal(f.adapter.discoveries, 0, 'no discovery ran for a refused command');
  assert.equal(log.opened.length, 0, 'no LAN session was opened');
  assert.equal(log.commands.length, 0);
  await assert.rejects(f.bridge.command(ID_A, 'start'), { code: 'control_disabled', status: 403 });
});

test('control mode routes start, pause and resume behind a fresh observation, serves the outcome and closes the session', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  let observedAt = new Date(T0 - 1_000).toISOString();
  let end: MowerCommandEnd = 'reflected';
  let failure: Error | null = null;
  const f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessions(log, async () => telemetry(observedAt), undefined, async (request) => {
      if (failure) throw failure;
      return outcome(request.kind, end, new Date(T0 + 5_000).toISOString());
    }),
  });
  await f.bridge.connect();
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.equal(state.operating_mode, 'control');
  assert.deepEqual(state.routes, { discovery: true, state: true, control: true, maps: false, settings: false });
  assert.deepEqual(state.control, { classes: ['start', 'pause', 'resume', 'stop'], max_state_age_ms: 30_000, read_back_ms: 20_000 });
  assertNoSecrets(JSON.stringify(state));
  // Without a successful observation nothing is written.
  const unknownState = await f.post(commandPath(ID_A, 'start'));
  assert.equal(unknownState.status, 409);
  assert.deepEqual(unknownState.json, { error: 'telemetry_stale' });
  assert.equal(log.opened.length, 0, 'a stale refusal opens no session');
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200);
  f.clock.now = T0 + 5_000;
  const started = await f.post(commandPath(ID_A, 'start'));
  assert.equal(started.status, 200, started.text);
  assertNoSecrets(started.text);
  assert.ok(!started.text.includes(HOST_A) && !started.text.includes('"dps"') && !started.text.includes('PRIVATE-BLOB') && !started.text.includes('155'), 'raw data points, reports and the host are absent');
  const at = new Date(T0 + 5_000).toISOString();
  assert.deepEqual(started.json, {
    contract: 1,
    id: ID_A,
    command: 'start',
    result: 'confirmed',
    write: { dp: '1', code: 'switch_go', value: true },
    sent_at: at,
    stage: 'reflected',
    end: 'reflected',
    before_observed_at: at,
    reply: { observed_at: at, return_code_zero: true, rejected: false },
    acknowledgement: { observed_at: at, sequence: 11, dp: '1' },
    activity: { observed_at: at, sequence: 12, value: 'mowing' },
    payload: null,
    reports: 2,
  });
  assert.deepEqual(log.commands, [{ kind: 'start' }]);
  assert.equal(log.opened.length, 2, 'the command opened its own bounded session');
  assert.deepEqual(log.opened[1], { id: ID_A, options: { host: HOST_A, timeoutMs: 10_000 } });
  assert.equal(log.disconnects, 2, 'the command session is closed');
  assert.equal(log.lastConnected(), false);
  // Freshness is the age of the last successful observation against the documented maximum.
  f.clock.now = T0 - 1_000 + 30_000;
  end = 'timed_out';
  const paused = (await f.post(commandPath(ID_A, 'pause'))).json as MowerCommandDocument;
  assert.equal(paused.result, 'uncertain', 'a timed out write is uncertain, never confirmed and never repeated');
  assert.equal(paused.stage, 'sent');
  assert.equal(paused.end, 'timed_out');
  assert.equal(paused.activity, null);
  assert.equal(paused.reports, 0);
  assert.deepEqual(paused.write, { dp: '2', code: 'pause', value: true });
  f.clock.now += 1;
  const tooOld = await f.post(commandPath(ID_A, 'resume'));
  assert.equal(tooOld.status, 409);
  assert.deepEqual(tooOld.json, { error: 'telemetry_stale' });
  assert.equal(log.commands.length, 2, 'the stale refusal reached no session');
  observedAt = new Date(f.clock.now).toISOString();
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200, 'a new observation renews the window');
  end = 'rejected';
  const resumed = (await f.post(commandPath(ID_A, 'resume'))).json as MowerCommandDocument;
  assert.equal(resumed.result, 'failed');
  assert.deepEqual(resumed.reply, { observed_at: new Date(T0 + 5_000).toISOString(), return_code_zero: false, rejected: true });
  assert.deepEqual(resumed.write, { dp: '2', code: 'pause', value: false });
  // Classes and ids are checked on the bridge.
  const unsupported = await f.post(commandPath(ID_A, 'return'));
  assert.equal(unsupported.status, 409);
  assert.deepEqual(unsupported.json, { error: 'command_unsupported' });
  const unknownKind = await f.post(commandPath(ID_A, 'jump'));
  assert.equal(unknownKind.status, 404);
  assert.deepEqual(unknownKind.json, { error: 'not_found' });
  const invalid = await f.post(commandPath('not-a-mower-id', 'start'));
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: 'invalid_mower_id' });
  const unknown = await f.post(commandPath(ID_B, 'start'));
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: 'unknown_mower' });
  assert.equal(log.commands.length, 3, 'refused classes and ids reached no session');
  // The library's typed refusals map to 409 with the library code, other failures to 503.
  failure = new EufyError('mower_command_map_saving');
  const refused = await f.post(commandPath(ID_A, 'start'));
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { error: 'mower_command_map_saving' });
  assert.equal(log.disconnects, log.opened.length, 'a refused command still closes its session');
  failure = new EufyError('mower_local_disconnected');
  const lost = await f.post(commandPath(ID_A, 'start'));
  assert.equal(lost.status, 503);
  assert.deepEqual(lost.json, { error: 'mower_local_disconnected' });
  failure = new TypeError('unexpected detail');
  const unexpected = await f.post(commandPath(ID_A, 'start'));
  assert.equal(unexpected.status, 503);
  assert.deepEqual(unexpected.json, { error: 'internal_error' });
  assert.ok(!unexpected.text.includes('unexpected detail'));
  await f.bridge.stop();
  assert.deepEqual(await settledHandles(handles), handles);
});

test('control mode routes stop, serves the map-saving payload as its reflection and keeps return unsupported', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  let end: MowerCommandEnd = 'reflected';
  const f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0 - 1_000).toISOString()), undefined, async (request) =>
      outcome(request.kind, end, new Date(T0 + 5_000).toISOString()),
    ),
  });
  await f.bridge.connect();
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200);
  f.clock.now = T0 + 5_000;
  const stopped = await f.post(commandPath(ID_A, 'stop'));
  assert.equal(stopped.status, 200, stopped.text);
  assertNoSecrets(stopped.text);
  assert.ok(!stopped.text.includes(HOST_A) && !stopped.text.includes('"dps"') && !stopped.text.includes('PRIVATE-BLOB'), 'raw data points, reports and the host are absent');
  const at = new Date(T0 + 5_000).toISOString();
  assert.deepEqual(stopped.json, {
    contract: 1,
    id: ID_A,
    command: 'stop',
    result: 'confirmed',
    write: { dp: '1', code: 'switch_go', value: false },
    sent_at: at,
    stage: 'reflected',
    end: 'reflected',
    before_observed_at: at,
    reply: { observed_at: at, return_code_zero: true, rejected: false },
    acknowledgement: { observed_at: at, sequence: 11, dp: '1' },
    activity: null,
    payload: { observed_at: at, sequence: 12, name: 'map_saving' },
    reports: 2,
  });
  assert.deepEqual(log.commands, [{ kind: 'stop' }]);
  assert.equal(log.disconnects, log.opened.length, 'the stop session is closed');
  // A stop whose read-back passed without the payload is uncertain, like every other class.
  end = 'timed_out';
  const uncertain = (await f.post(commandPath(ID_A, 'stop'))).json as MowerCommandDocument;
  assert.equal(uncertain.result, 'uncertain');
  assert.equal(uncertain.end, 'timed_out');
  assert.equal(uncertain.activity, null);
  assert.equal(uncertain.payload, null);
  // Return stays unsupported: the owned firmware ignored DP 3 from paused and from the stopped task.
  const unsupported = await f.post(commandPath(ID_A, 'return'));
  assert.equal(unsupported.status, 409);
  assert.deepEqual(unsupported.json, { error: 'command_unsupported' });
  assert.equal(log.commands.length, 2, 'return reached no session');
  await f.bridge.stop();
  assert.deepEqual(await settledHandles(handles), handles);
});

test('a command needs a configured host, a non-stale observation and exclusive ownership of the mower', async (t) => {
  const log = sessionLog();
  let openFailure: string | null = null;
  let queryFailure: Error | null = null;
  const f = await fixture(t, { hosts: { [ID_A]: HOST_A }, ...CONTROL_MODE }, {
    openLocalSession: sessions(
      log,
      async () => {
        if (queryFailure) throw queryFailure;
        return telemetry(new Date(T0).toISOString());
      },
      () => openFailure,
      async (request) => {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return outcome(request.kind, 'reflected', new Date(T0).toISOString());
      },
    ),
  });
  f.adapter.devices = [device(ID_A), device(ID_B)];
  await f.bridge.connect();
  const noHost = await f.post(commandPath(ID_B, 'start'));
  assert.equal(noHost.status, 503);
  assert.deepEqual(noHost.json, { error: 'mower_host_unconfigured' });
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200);
  const [one, two] = await Promise.all([f.post(commandPath(ID_A, 'start')), f.post(commandPath(ID_A, 'pause'))]);
  const statuses = [one.status, two.status].sort();
  assert.deepEqual(statuses, [200, 409], 'one command owns the mower at a time');
  assert.deepEqual((one.status === 409 ? one : two).json, { error: 'command_in_progress' });
  assert.equal(log.commands.length, 1, 'the second command never reached a session');
  // A failed state query leaves the mower stale until a query succeeds again, whatever the age.
  queryFailure = new EufyError('mower_local_protocol_error');
  assert.equal(((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument).stale, true);
  const stale = await f.post(commandPath(ID_A, 'start'));
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.json, { error: 'telemetry_stale' });
  queryFailure = null;
  assert.equal(((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument).stale, false);
  openFailure = 'mower_local_unreachable';
  const unreachable = await f.post(commandPath(ID_A, 'start'));
  assert.equal(unreachable.status, 503);
  assert.deepEqual(unreachable.json, { error: 'mower_local_unreachable' });
  assert.equal(log.commands.length, 1, 'a failed session open never reaches a command');
});

test('shutdown aborts an in-flight command, answers it and leaves no handles', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessions(
      log,
      async () => telemetry(new Date(T0).toISOString()),
      undefined,
      (_request, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new EufyError('request_aborted')), { once: true })),
    ),
  });
  await f.bridge.connect();
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200);
  const pending = f.post(commandPath(ID_A, 'start'));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(log.commands.length, 1);
  await f.bridge.stop();
  const aborted = await pending;
  assert.equal(aborted.status, 503);
  assert.deepEqual(aborted.json, { error: 'request_aborted' });
  assert.equal(log.disconnects, 2, 'the aborted command session is closed');
  await assert.rejects(f.bridge.command(ID_A, 'start'), { code: 'bridge_not_running' });
  assert.deepEqual(await settledHandles(handles), handles);
});

test('the state route serves the typed settings of the same query with their bounds and nothing raw', async (t) => {
  const log = sessionLog();
  let values: Record<string, string | number | boolean> = SETTING_DPS;
  let schema: MowerDpSchemaEntry[] | undefined = SETTING_SCHEMA;
  let queryFailure: Error | null = null;
  const observedAt = new Date(T0).toISOString();
  const open = (current: MowerDpSchemaEntry[] | undefined) =>
    sessions(
      log,
      async () => {
        if (queryFailure) throw queryFailure;
        return telemetry(observedAt, 85, undefined, values);
      },
      undefined,
      undefined,
      current ? { schema: current } : {},
    );
  let openSession = open(schema);
  const f = await fixture(t, { host: HOST_A }, { openLocalSession: (id, options, signal) => openSession(id, options, signal) });
  await f.bridge.connect();
  const reply = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(reply.status, 200);
  assert.equal(log.queries, 1, 'the settings come from the one state query');
  assert.ok(!reply.text.includes('"dps"') && !reply.text.includes('PRIVATE-BLOB') && !reply.text.includes('"110"'), 'raw data points are absent');
  assert.deepEqual((reply.json as MowerStateDocument).settings, {
    mow_height: { state: 'reported', value: 40, writable: true, min: 25, max: 75, step: 1, unit: 'mm' },
    volume: { state: 'reported', value: 20, writable: true, min: 0, max: 100, step: 1, unit: '%' },
    smart_no_go_zones: { state: 'reported', value: true, writable: true },
    sparse_lawn_optimization: { state: 'reported', value: false, writable: true },
    rain_auto_return: { state: 'reported', value: true, writable: false },
    child_lock: { state: 'reported', value: true, writable: false },
    bird_view_capture: { state: 'reported', value: false, writable: false },
  });
  // Without the device's declaration nothing reads as writable, and a bad value stays invalid.
  schema = undefined;
  openSession = open(schema);
  values = { ...SETTING_DPS, '110': 80, '26': 'loud' };
  const undeclared = (await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument;
  assert.deepEqual(undeclared.settings.mow_height, { state: 'invalid' });
  assert.deepEqual(undeclared.settings.volume, { state: 'invalid' });
  assert.deepEqual(undeclared.settings.smart_no_go_zones, { state: 'reported', value: true, writable: false });
  // A failed query serves the last good settings as stale, never a guess.
  queryFailure = new EufyError('mower_local_protocol_error');
  const stale = (await f.get(`${MOWERS_PATH}/${ID_A}/state`)).json as MowerStateDocument;
  assert.equal(stale.stale, true);
  assert.deepEqual(stale.settings, undeclared.settings);
});

test('read_only settings mode answers every settings route with 403 before discovery, the library or a session', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      setting: async (request) => settingOutcome(request, 'reflected', new Date(T0).toISOString(), 40),
    }),
  });
  await f.bridge.connect();
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.equal(state.routes.settings, false);
  for (const [key, value] of [
    ['mow_height', '45'],
    ['volume', '30'],
    ['rain_auto_return', 'false'],
    ['child_lock', 'false'],
    ['cut_height', '45'],
  ] as const) {
    const refused = await f.post(settingPath(ID_A, key, value));
    assert.equal(refused.status, 403, key);
    assert.deepEqual(refused.json, { error: 'settings_disabled' });
  }
  assert.equal(f.adapter.discoveries, 0, 'no discovery ran for a refused setting');
  assert.equal(log.opened.length, 0, 'no LAN session was opened');
  assert.equal(log.settings.length, 0);
  await assert.rejects(f.bridge.setting(ID_A, 'mow_height', '45'), { code: 'settings_disabled', status: 403 });
});

test('write mode routes one setting, serves the outcome and closes the session', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  let end: MowerSettingOutcome['end'] = 'reflected';
  let other: unknown;
  let failure: Error | null = null;
  const at = new Date(T0 + 2_000).toISOString();
  const f = await fixture(t, { host: HOST_A, ...SETTINGS_WRITE }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      setting: async (request) => {
        if (failure) throw failure;
        return settingOutcome(request, end, at, request.name === 'mowHeight' ? 40 : true, other);
      },
    }),
  });
  await f.bridge.connect();
  const state = (await f.get(STATE_PATH)).json as BridgeState;
  assert.deepEqual(state.routes, { discovery: true, state: true, control: false, maps: false, settings: true });
  assert.equal(state.control, null, 'settings writes need no control mode');
  // The library runs its own fresh query, so no earlier state observation is required.
  const changed = await f.post(settingPath(ID_A, 'mow_height', '45'));
  assert.equal(changed.status, 200, changed.text);
  assertNoSecrets(changed.text);
  assert.ok(!changed.text.includes(HOST_A) && !changed.text.includes('"dps"') && !changed.text.includes('PRIVATE-BLOB') && !changed.text.includes('155'), 'raw data points, reports and the host are absent');
  assert.deepEqual(changed.json, {
    contract: 1,
    id: ID_A,
    setting: 'mow_height',
    result: 'confirmed',
    write: { dp: '110', code: 'mow_height', value: 45 },
    previous: 40,
    sent_at: at,
    stage: 'reflected',
    end: 'reflected',
    before_observed_at: at,
    reply: { observed_at: at, return_code_zero: true, rejected: false },
    reflection: { observed_at: at, sequence: 21, value: 45 },
    other: null,
    reports: 1,
  });
  assert.deepEqual(log.settings, [{ name: 'mowHeight', value: 45 }]);
  assert.deepEqual(log.opened, [{ id: ID_A, options: { host: HOST_A, timeoutMs: 10_000 } }]);
  assert.equal(log.disconnects, 1, 'the setting session is closed');
  assert.equal(log.lastConnected(), false);
  // A switch value is a boolean. A timed out write is uncertain and carries the other value it saw.
  end = 'timed_out';
  other = true;
  const uncertain = (await f.post(settingPath(ID_A, 'smart_no_go_zones', 'false'))).json as MowerSettingDocument;
  assert.equal(uncertain.result, 'uncertain', 'a timed out write is never confirmed and never repeated');
  assert.equal(uncertain.stage, 'sent');
  assert.deepEqual(uncertain.write, { dp: '132', code: 'enable_smart_forbid_zone', value: false });
  assert.equal(uncertain.previous, true);
  assert.deepEqual(uncertain.other, { observed_at: at, sequence: 20, value: true });
  assert.equal(uncertain.reflection, null);
  // Another value of an unexpected type is never served raw.
  other = { raw: 'PRIVATE-BLOB' };
  const hidden = await f.post(settingPath(ID_A, 'sparse_lawn_optimization', 'true'));
  assert.equal((hidden.json as MowerSettingDocument).other?.value, null);
  assert.ok(!hidden.text.includes('PRIVATE-BLOB'));
  other = undefined;
  end = 'rejected';
  const rejected = (await f.post(settingPath(ID_A, 'volume', '30'))).json as MowerSettingDocument;
  assert.equal(rejected.result, 'failed');
  assert.deepEqual(rejected.reply, { observed_at: at, return_code_zero: false, rejected: true });
  assert.deepEqual(log.settings.map((request) => [request.name, request.value]), [
    ['mowHeight', 45],
    ['smartNoGoZones', false],
    ['sparseLawnOptimization', true],
    ['volume', 30],
  ]);
  // The library's typed refusals map to 409 with the library code, other failures to 503.
  failure = new EufyError('mower_setting_already_set');
  const refused = await f.post(settingPath(ID_A, 'mow_height', '40'));
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { error: 'mower_setting_already_set' });
  assert.equal(log.disconnects, log.opened.length, 'a refused setting still closes its session');
  failure = new EufyError('mower_local_disconnected');
  const lost = await f.post(settingPath(ID_A, 'mow_height', '45'));
  assert.equal(lost.status, 503);
  assert.deepEqual(lost.json, { error: 'mower_local_disconnected' });
  failure = new TypeError('unexpected detail');
  const unexpected = await f.post(settingPath(ID_A, 'mow_height', '45'));
  assert.equal(unexpected.status, 503);
  assert.deepEqual(unexpected.json, { error: 'internal_error' });
  assert.ok(!unexpected.text.includes('unexpected detail'));
  assert.equal(log.settings.length, 7, 'every request reached the library exactly once');
  await f.bridge.stop();
  assert.deepEqual(await settledHandles(handles), handles);
});

test('the settings route checks the key, the value, the mower and ownership on the bridge first', async (t) => {
  const log = sessionLog();
  let release: () => void = () => {};
  const f = await fixture(t, { hosts: { [ID_A]: HOST_A }, ...SETTINGS_WRITE, ...CONTROL_MODE }, {
    openLocalSession: sessions(
      log,
      async () => telemetry(new Date(T0).toISOString()),
      undefined,
      async (request) => outcome(request.kind, 'reflected', new Date(T0).toISOString()),
      {
        setting: async (request) => {
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return settingOutcome(request, 'reflected', new Date(T0).toISOString(), 40);
        },
      },
    ),
  });
  f.adapter.devices = [device(ID_A), device(ID_B)];
  await f.bridge.connect();
  // Rain and child protection and the bird-view capture are read only whatever the value.
  for (const key of ['rain_auto_return', 'child_lock', 'bird_view_capture']) {
    for (const value of ['true', 'false']) {
      const refused = await f.post(settingPath(ID_A, key, value));
      assert.equal(refused.status, 409, key);
      assert.deepEqual(refused.json, { error: 'mower_setting_read_only' });
    }
  }
  const unknown = await f.post(settingPath(ID_A, 'cut_height', '45'));
  assert.equal(unknown.status, 404);
  assert.deepEqual(unknown.json, { error: 'not_found' });
  for (const value of [undefined, '', 'yes', 'True', '4.5', '1e3', '0x10', '1234567', ' 45', '45 ']) {
    const refused = await f.post(settingPath(ID_A, 'mow_height', value));
    assert.equal(refused.status, 400, String(value));
    assert.deepEqual(refused.json, { error: 'invalid_setting_value' });
  }
  const invalid = await f.post(settingPath('not-a-mower-id', 'mow_height', '45'));
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.json, { error: 'invalid_mower_id' });
  assert.equal(f.adapter.discoveries, 0, 'every check above ran before discovery');
  const noHost = await f.post(settingPath(ID_B, 'mow_height', '45'));
  assert.equal(noHost.status, 503);
  assert.deepEqual(noHost.json, { error: 'mower_host_unconfigured' });
  assert.equal(log.settings.length, 0, 'no refused request reached a session');
  // One write, a setting or a command, owns the mower at a time.
  assert.equal((await f.get(`${MOWERS_PATH}/${ID_A}/state`)).status, 200);
  const pending = f.post(settingPath(ID_A, 'mow_height', '45'));
  for (let i = 0; i < 100 && log.settings.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  const second = await f.post(settingPath(ID_A, 'volume', '30'));
  assert.equal(second.status, 409);
  assert.deepEqual(second.json, { error: 'command_in_progress' });
  const command = await f.post(commandPath(ID_A, 'start'));
  assert.equal(command.status, 409);
  assert.deepEqual(command.json, { error: 'command_in_progress' });
  release();
  assert.equal((await pending).status, 200);
  assert.equal(log.settings.length, 1, 'the refused writes never reached a session');
  assert.equal(log.commands.length, 0);
});

test('shutdown aborts an in-flight setting write, answers it and leaves no handles', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A, ...SETTINGS_WRITE }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      setting: (_request, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new EufyError('request_aborted')), { once: true })),
    }),
  });
  await f.bridge.connect();
  const pending = f.post(settingPath(ID_A, 'mow_height', '45'));
  for (let i = 0; i < 100 && log.settings.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(log.settings.length, 1);
  await f.bridge.stop();
  const aborted = await pending;
  assert.equal(aborted.status, 503);
  assert.deepEqual(aborted.json, { error: 'request_aborted' });
  assert.equal(log.disconnects, 1, 'the aborted setting session is closed');
  await assert.rejects(f.bridge.setting(ID_A, 'mow_height', '45'), { code: 'bridge_not_running' });
  assert.deepEqual(await settledHandles(handles), handles);
});

// ── Work parameters, bridge 0.11.0 ─────────────────────────────────────────────

/** A tiny protobuf writer for synthetic DP 155 values: varints, tags and wrapper messages. */
function varint(value: number): number[] {
  const out: number[] = [];
  let rest = value;
  while (rest >= 0x80) {
    out.push((rest & 0x7f) | 0x80);
    rest = Math.floor(rest / 128);
  }
  out.push(rest);
  return out;
}
const field = (number: number, ...content: number[][]): number[] => {
  const bytes = content.flat();
  return [...varint((number << 3) | 2), ...varint(bytes.length), ...bytes];
};
const int = (number: number, value: number): number[] => [...varint(number << 3), ...varint(value)];
/** A wrapper around field 1, empty for zero like the app's proto3 encoder. */
const wrapped = (number: number, value: number): number[] => (value === 0 ? field(number) : field(number, int(1, value)));
/** A synthetic complete work parameter message with invented values. */
function workValue(mowSpeed = 1, bladeSpeed = 0): string {
  const bytes = [
    ...wrapped(1, 55),
    ...wrapped(2, mowSpeed),
    ...wrapped(3, 120),
    ...field(4, int(1, 0), field(2, int(1, 30)), int(5, 30)),
    ...wrapped(5, 70),
    ...wrapped(6, bladeSpeed),
    ...int(7, 70),
  ];
  return Buffer.from(bytes).toString('base64');
}
const CLOUD_AT = new Date(T0 - 60_000).toISOString();
const REPORTED_WORK_PARAMETERS: WorkParametersDocument = {
  state: 'reported',
  source: 'cloud',
  observed_at: CLOUD_AT,
  error: null,
  mow_speed: { value: 'medium', writable: true, options: MOW_SPEEDS },
  blade_speed: { value: 'low', writable: true, options: BLADE_SPEEDS },
  edge_distance: 120,
  mow_spacing: 70,
  direction: { mode: 'single', single_angle: 30, current_angle: 30 },
};

/** Synthetic work parameter outcome in the library's shape. Snapshots carry a private raw data point. */
function workParameterOutcome(
  request: MowerWorkParameterRequest,
  end: MowerWorkParameterOutcome['end'],
  at: string,
  previous: MowerWorkParameterOutcome['previous'],
  other?: MowerWorkParameterOutcome['previous'],
): MowerWorkParameterOutcome {
  const snapshot = { source: 'local-tuya-3.5' as const, observedAt: at, dps: { '118': 100, '156': 'PRIVATE-BLOB' } };
  const base = {
    name: request.name,
    write: { dp: '155' as const, code: 'reserved_raw_155' as const, field: request.name === 'mowSpeed' ? 2 : 6, value: request.value, encoded: 'PRIVATE-MESSAGE' },
    cloud: { observedAt: CLOUD_AT, parameters: {} },
    before: snapshot,
    previous,
    sentAt: at,
    reply: { observedAt: at, returnCodeZero: true, rejected: false },
  };
  const report = { ...snapshot, kind: 'device-report' as const, sequence: 31, dps: { '156': 'PRIVATE-BLOB' } };
  const otherField = other === undefined ? {} : { other: { observedAt: at, sequence: 30, value: other } };
  if (end === 'reflected') {
    const parameters = {
      mowHeight: 55,
      mowSpeed: request.name === 'mowSpeed' ? request.value : ('medium' as const),
      edgeDistance: 120,
      mowSpacing: 70,
      bladeSpeed: request.name === 'bladeSpeed' ? request.value : ('low' as const),
    } as MowerWorkParameterOutcome['cloud']['parameters'];
    return { ...base, stage: 'reflected', end, reflection: { observedAt: at, sequence: 31, value: request.value, parameters }, reports: [report] };
  }
  if (end === 'rejected') return { ...base, stage: 'sent', end, reply: { observedAt: at, returnCodeZero: false, rejected: true }, reports: [] };
  return { ...base, ...otherField, stage: 'sent', end, reports: [] };
}

test('the state route serves the work parameters from a cloud reading taken at most once per refresh age', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, { openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())), workParametersRefreshMs: 60_000 });
  let reads = 0;
  let answer = async (): Promise<{ observedAt: string; value: string | null | undefined }> => ({ observedAt: CLOUD_AT, value: workValue() });
  f.adapter.readCloudWorkParameters = async (id) => {
    assert.equal(id, ID_A);
    reads += 1;
    return answer();
  };
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  const first = await f.get(path);
  assert.equal(first.status, 200);
  assert.deepEqual((first.json as MowerStateDocument).work_parameters, REPORTED_WORK_PARAMETERS);
  assert.ok(!first.text.includes(workValue()), 'the raw value is never served');
  assert.equal(log.queries, 1, 'the LAN query is unchanged');
  // Within the refresh age every answer reuses the reading.
  await f.get(path);
  assert.equal(reads, 1);
  // A failed reading keeps the last values and names its code.
  f.clock.now += 60_000;
  answer = async () => {
    throw new EufyError('mower_request_failed');
  };
  const failed = (await f.get(path)).json as MowerStateDocument;
  assert.equal(reads, 2);
  assert.deepEqual(failed.work_parameters, { ...REPORTED_WORK_PARAMETERS, error: 'mower_request_failed' });
  assert.equal(failed.stale, false, 'a failed cloud reading never makes the LAN state stale');
  // A named value the library does not write is served but not writable, a missing value as null.
  f.clock.now += 60_000;
  answer = async () => ({ observedAt: CLOUD_AT, value: workValue(3, 2) });
  const auto = ((await f.get(path)).json as MowerStateDocument).work_parameters;
  assert.deepEqual(auto.mow_speed, { value: 'auto', writable: false, options: MOW_SPEEDS });
  assert.deepEqual(auto.blade_speed, { value: 'high', writable: true, options: BLADE_SPEEDS });
  assert.equal(auto.error, null);
  f.clock.now += 60_000;
  answer = async () => ({ observedAt: CLOUD_AT, value: undefined });
  const missing = ((await f.get(path)).json as MowerStateDocument).work_parameters;
  assert.equal(missing.state, 'missing');
  assert.deepEqual(missing.mow_speed, { value: null, writable: false, options: MOW_SPEEDS });
  assert.equal(missing.edge_distance, null);
  assert.equal(reads, 4);
});

test('a slow cloud reading never holds a state answer beyond the wait bound and lands later', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, { openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())), workParametersWaitMs: 50 });
  let release: () => void = () => {};
  f.adapter.readCloudWorkParameters = () =>
    new Promise((resolve) => {
      release = () => resolve({ observedAt: CLOUD_AT, value: workValue() });
    });
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  const started = Date.now();
  const early = (await f.get(path)).json as MowerStateDocument;
  assert.ok(Date.now() - started < 1_000);
  assert.equal(early.work_parameters.state, 'unavailable');
  assert.equal(early.work_parameters.error, null, 'a running reading is no failure');
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(((await f.get(path)).json as MowerStateDocument).work_parameters, REPORTED_WORK_PARAMETERS);
});

test('write mode routes one work parameter, serves the outcome and shows a confirmed value at once', async (t) => {
  const handles = await baselineHandles();
  const log = sessionLog();
  let end: MowerWorkParameterOutcome['end'] = 'reflected';
  let other: MowerWorkParameterOutcome['previous'] | undefined;
  let failure: Error | null = null;
  const at = new Date(T0 + 2_000).toISOString();
  const f = await fixture(t, { host: HOST_A, ...SETTINGS_WRITE }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      workParameter: async (request) => {
        if (failure) throw failure;
        return workParameterOutcome(request, end, at, request.name === 'bladeSpeed' ? 'low' : 'medium', other);
      },
    }),
  });
  let reads = 0;
  f.adapter.readCloudWorkParameters = async () => {
    reads += 1;
    return { observedAt: CLOUD_AT, value: workValue() };
  };
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  assert.deepEqual(((await f.get(path)).json as MowerStateDocument).work_parameters, REPORTED_WORK_PARAMETERS);
  const changed = await f.post(settingPath(ID_A, 'blade_speed', 'high'));
  assert.equal(changed.status, 200, changed.text);
  assertNoSecrets(changed.text);
  assert.ok(!changed.text.includes(HOST_A) && !changed.text.includes('PRIVATE') && !changed.text.includes('"dps"'), 'raw data, the message and the host are absent');
  assert.deepEqual(changed.json as MowerWorkParameterDocument, {
    contract: 1,
    id: ID_A,
    setting: 'blade_speed',
    result: 'confirmed',
    write: { dp: '155', code: 'reserved_raw_155', field: 6, value: 'high' },
    previous: 'low',
    cloud_observed_at: CLOUD_AT,
    sent_at: at,
    stage: 'reflected',
    end: 'reflected',
    before_observed_at: at,
    reply: { observed_at: at, return_code_zero: true, rejected: false },
    reflection: { observed_at: at, sequence: 31, value: 'high' },
    other: null,
    reports: 1,
  });
  assert.deepEqual(log.workParameters, [{ name: 'bladeSpeed', value: 'high' }]);
  assert.equal(log.disconnects, log.opened.length, 'the write session is closed');
  // The reflecting LAN report replaces the served values at once, without a cloud reading.
  const after = ((await f.get(path)).json as MowerStateDocument).work_parameters;
  assert.equal(after.source, 'local-tuya-3.5');
  assert.equal(after.observed_at, at);
  assert.deepEqual(after.blade_speed, { value: 'high', writable: true, options: BLADE_SPEEDS });
  assert.equal(reads, 1);
  // An uncertain write changes nothing that is served and names the other value it saw.
  end = 'timed_out';
  other = 'medium';
  const uncertain = (await f.post(settingPath(ID_A, 'mow_speed', 'adaptive_high'))).json as MowerWorkParameterDocument;
  assert.equal(uncertain.result, 'uncertain');
  assert.deepEqual(uncertain.write, { dp: '155', code: 'reserved_raw_155', field: 2, value: 'adaptive_high' });
  assert.deepEqual(uncertain.other, { observed_at: at, sequence: 30, value: 'medium' });
  assert.equal(uncertain.reflection, null);
  assert.equal(((await f.get(path)).json as MowerStateDocument).work_parameters.mow_speed.value, 'medium');
  end = 'rejected';
  other = undefined;
  assert.equal(((await f.post(settingPath(ID_A, 'mow_speed', 'low'))).json as MowerWorkParameterDocument).result, 'failed');
  // Values the library does not write and the read-only parameters never reach it.
  for (const [key, value, status, code] of [
    ['mow_speed', 'auto', 400, 'invalid_setting_value'],
    ['mow_speed', 'fast', 400, 'invalid_setting_value'],
    ['blade_speed', 'adaptive_high', 400, 'invalid_setting_value'],
    ['blade_speed', 'HIGH', 400, 'invalid_setting_value'],
    ['blade_speed', undefined, 400, 'invalid_setting_value'],
    ['edge_distance', '100', 409, 'mower_setting_read_only'],
    ['mow_spacing', '100', 409, 'mower_setting_read_only'],
    ['direction', '90', 409, 'mower_setting_read_only'],
  ] as const) {
    const refused = await f.post(settingPath(ID_A, key, value));
    assert.equal(refused.status, status, `${key} ${value}`);
    assert.deepEqual(refused.json, { error: code });
  }
  // The library's typed refusals map to 409, other failures to 503.
  failure = new EufyError('mower_setting_evidence_missing');
  const refused = await f.post(settingPath(ID_A, 'blade_speed', 'medium'));
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { error: 'mower_setting_evidence_missing' });
  failure = new EufyError('mower_local_disconnected');
  assert.equal((await f.post(settingPath(ID_A, 'blade_speed', 'medium'))).status, 503);
  assert.equal(log.workParameters.length, 5, 'every routed write reached the library exactly once');
  assert.equal(log.settings.length, 0);
  await f.bridge.stop();
  assert.deepEqual(await settledHandles(handles), handles);
});

test('read_only settings mode refuses the work parameters with 403 before the library', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      workParameter: async (request) => workParameterOutcome(request, 'reflected', new Date(T0).toISOString(), 'low'),
    }),
  });
  await f.bridge.connect();
  for (const [key, value] of [
    ['mow_speed', 'low'],
    ['blade_speed', 'high'],
    ['edge_distance', '100'],
  ] as const) {
    const refused = await f.post(settingPath(ID_A, key, value));
    assert.equal(refused.status, 403, key);
    assert.deepEqual(refused.json, { error: 'settings_disabled' });
  }
  assert.equal(log.opened.length, 0);
  assert.equal(log.workParameters.length, 0);
});

test('a cloud reading that began before a confirmed write never replaces the reflected values', async (t) => {
  const log = sessionLog();
  const at = new Date(T0 + 2_000).toISOString();
  const f = await fixture(t, { host: HOST_A, ...SETTINGS_WRITE }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString()), undefined, undefined, {
      workParameter: async (request) => workParameterOutcome(request, 'reflected', at, 'low'),
    }),
    workParametersRefreshMs: 60_000,
    workParametersWaitMs: 20,
  });
  let release: () => void = () => {};
  f.adapter.readCloudWorkParameters = async () => ({ observedAt: CLOUD_AT, value: workValue() });
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  await f.get(path);
  // The next reading hangs, and the write confirms while it runs.
  f.clock.now += 60_000;
  f.adapter.readCloudWorkParameters = () =>
    new Promise((resolve) => {
      release = () => resolve({ observedAt: new Date(T0 + 60_000).toISOString(), value: workValue() });
    });
  const during = ((await f.get(path)).json as MowerStateDocument).work_parameters;
  assert.equal(during.blade_speed.value, 'low', 'the older values while the reading runs');
  const written = (await f.post(settingPath(ID_A, 'blade_speed', 'high'))).json as MowerWorkParameterDocument;
  assert.equal(written.result, 'confirmed');
  // The cloud's cache still holds the older value when the reading finally answers.
  release();
  await new Promise((resolve) => setImmediate(resolve));
  const after = ((await f.get(path)).json as MowerStateDocument).work_parameters;
  assert.equal(after.source, 'local-tuya-3.5');
  assert.equal(after.blade_speed.value, 'high');
});

test('cloud activity and charger share source, receipt age, refresh and failure without replacing LAN status', async (t) => {
  const log = sessionLog();
  const f = await fixture(t, { host: HOST_A }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())),
  });
  let reads = 0;
  let failure = false;
  f.adapter.cloudStatusValue = wirePayload({ 1: 2, 3: 1 });
  f.adapter.cloudChargerValue = wirePayload({ 2: 0 });
  f.adapter.readCloudWorkParameters = async (id) => {
    assert.equal(id, ID_A);
    reads++;
    if (failure) throw new EufyError('mower_request_failed');
    return { observedAt: new Date(f.clock.now).toISOString(), value: workValue() };
  };
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  const first = (await f.get(path)).json as MowerStateDocument;
  assert.deepEqual(first.cloud_status, {
    source: 'cloud', observed_at: new Date(T0).toISOString(), age_ms: 0, stale: false, error: null,
    status: { state: 'reported', value: 'mowing' },
    charger: { state: 'reported', connected: false },
  });
  assert.equal(first.status.state, 'missing');
  assert.equal(first.source, 'local-tuya-3.5');
  assert.equal(first.command, null);
  assert.equal(first.work_parameters.state, 'reported');
  f.clock.now += 10_000;
  const cached = (await f.get(path)).json as MowerStateDocument;
  assert.equal(cached.cloud_status.age_ms, 10_000);
  assert.equal(reads, 1, 'one request supplies both fields and is cached between activity refreshes');
  f.clock.now += 20_000;
  f.adapter.cloudStatusValue = '';
  f.adapter.cloudChargerValue = wirePayload({ 2: 1 });
  const idle = (await f.get(path)).json as MowerStateDocument;
  assert.deepEqual(idle.cloud_status.status, { state: 'reported', value: 'idle' });
  assert.deepEqual(idle.cloud_status.charger, { state: 'reported', connected: true });
  assert.equal(reads, 2, 'activity refreshes before the settings cache expires');
  assert.equal(idle.work_parameters.observed_at, first.work_parameters.observed_at);
  f.clock.now += 30_000;
  failure = true;
  const failed = (await f.get(path)).json as MowerStateDocument;
  assert.equal(failed.stale, false, 'cloud failure leaves healthy LAN telemetry intact');
  assert.equal(failed.cloud_status.stale, true);
  assert.equal(failed.cloud_status.error, 'mower_request_failed');
  assert.equal(failed.cloud_status.observed_at, idle.cloud_status.observed_at);
  assert.deepEqual(failed.cloud_status.status, idle.cloud_status.status);
  assert.deepEqual(failed.cloud_status.charger, idle.cloud_status.charger);
  failure = false;
  f.clock.now += 30_000;
  f.adapter.cloudStatusValue = null;
  f.adapter.cloudChargerValue = null;
  const invalid = (await f.get(path)).json as MowerStateDocument;
  assert.deepEqual(invalid.cloud_status.status, { state: 'invalid' });
  assert.equal(invalid.cloud_status.error, null);
  assert.deepEqual(invalid.cloud_status.charger, { state: 'invalid' });
  f.clock.now += 30_000;
  f.adapter.cloudStatusValue = undefined;
  f.adapter.cloudChargerValue = undefined;
  assert.deepEqual(((await f.get(path)).json as MowerStateDocument).cloud_status.status, { state: 'missing' });
  assert.deepEqual(((await f.get(path)).json as MowerStateDocument).cloud_status.charger, { state: 'missing' });
  assert.equal(log.commands.length, 0);
  assert.equal(log.workParameters.length, 0);
});

test('cloud activity expires while a slow refresh is pending and cannot make stale LAN state command-ready', async (t) => {
  const log = sessionLog();
  let localFails = false;
  const f = await fixture(t, { host: HOST_A, ...CONTROL_MODE }, {
    openLocalSession: sessions(log, async () => {
      if (localFails) throw new EufyError('mower_local_unreachable');
      return telemetry(new Date(T0).toISOString());
    }),
    workParametersWaitMs: 10,
  });
  f.adapter.cloudStatusValue = wirePayload({ 1: 2, 3: 1 });
  f.adapter.cloudChargerValue = wirePayload({ 2: 1 });
  f.adapter.readCloudWorkParameters = async () => ({ observedAt: new Date(T0).toISOString(), value: workValue() });
  await f.bridge.connect();
  const path = `${MOWERS_PATH}/${ID_A}/state`;
  assert.equal(((await f.get(path)).json as MowerStateDocument).cloud_status.stale, false);
  f.clock.now += 90_001;
  let release: () => void = () => {};
  f.adapter.readCloudWorkParameters = () => new Promise((resolve) => {
    release = () => resolve({ observedAt: new Date(f.clock.now).toISOString(), value: workValue() });
  });
  const expired = (await f.get(path)).json as MowerStateDocument;
  assert.equal(expired.cloud_status.stale, true);
  assert.deepEqual(expired.cloud_status.charger, { state: 'reported', connected: true });
  assert.equal(expired.cloud_status.age_ms, 90_001);
  assert.equal(expired.cloud_status.error, null);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  localFails = true;
  const failed = (await f.get(path)).json as MowerStateDocument;
  assert.equal(failed.stale, true);
  assert.equal(failed.cloud_status.stale, false);
  const refused = await f.post(commandPath(ID_A, 'start'));
  assert.equal(refused.status, 409);
  assert.deepEqual(refused.json, { error: 'telemetry_stale' });
  assert.equal(log.commands.length, 0, 'cloud evidence never enables or confirms a physical command');
});

test('bridge shutdown awaits in-flight cloud state reads before shutting down the client', async (t) => {
  const log = sessionLog();
  const order: string[] = [];
  let releaseCloud: () => void = () => {};
  const f = await fixture(t, { host: HOST_A }, {
    openLocalSession: sessions(log, async () => telemetry(new Date(T0).toISOString())),
    workParametersWaitMs: 10,
  });
  const baseShutdown = f.adapter.shutdown.bind(f.adapter);
  f.adapter.shutdown = async () => {
    order.push('shutdown');
    await baseShutdown();
  };
  f.adapter.readCloudWorkParameters = () => new Promise((resolve) => {
    releaseCloud = () => {
      order.push('cloud_read_settled');
      resolve({ observedAt: new Date(T0).toISOString(), value: workValue() });
    };
  });
  await f.bridge.connect();
  // Trigger a state request whose slow cloud read outlasts workParametersWaitMs.
  const state = await f.get(`${MOWERS_PATH}/${ID_A}/state`);
  assert.equal(state.status, 200);
  const stopping = f.bridge.stop();
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.deepEqual(order, [], 'client.shutdown must wait for in-flight cloud reads');
  releaseCloud();
  await stopping;
  assert.deepEqual(order, ['cloud_read_settled', 'shutdown']);
});
