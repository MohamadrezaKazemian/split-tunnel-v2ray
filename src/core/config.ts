import type { Outbound } from './links';
import { isWindowsPath, matchesRule, normalizePath, safeAppRoot, type AppRule, type RunningApp } from './processes';

export type SelectedApp = AppRule;
export type TunnelMode = 'inclusive' | 'exclusive' | 'whole';
export interface ConfigOptions {
  proxy: Outbound;
  apps: AppRule[];
  mode?: TunnelMode;
  running?: RunningApp[];
  logLevel?: 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal' | 'panic';
}

const privateNetworks = ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', 'fe80::/10', 'fc00::/7'];
const objectValue = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const textValue = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const xrayPath = (path: string) => normalizePath(path).replace(/\\/g, '/');

export function xrayOutbound(proxy: Outbound): Record<string, unknown> {
  const type = proxy.type;
  let settings: Record<string, unknown>;
  if (type === 'vless') {
    settings = {
      vnext: [{
        address: proxy.server,
        port: proxy.server_port,
        users: [{
          id: proxy.uuid,
          encryption: proxy.encryption || 'none',
          ...(textValue(proxy.flow) ? { flow: proxy.flow } : {}),
        }],
      }],
    };
  } else if (type === 'vmess') {
    settings = {
      vnext: [{
        address: proxy.server,
        port: proxy.server_port,
        users: [{
          id: proxy.uuid,
          alterId: typeof proxy.alter_id === 'number' ? proxy.alter_id : 0,
          security: proxy.security || 'auto',
        }],
      }],
    };
  } else if (type === 'trojan') {
    settings = { servers: [{ address: proxy.server, port: proxy.server_port, password: proxy.password }] };
  } else if (type === 'shadowsocks') {
    settings = { servers: [{ address: proxy.server, port: proxy.server_port, method: proxy.method, password: proxy.password }] };
  } else {
    throw new Error(`Unsupported proxy protocol: ${type}`);
  }

  const streamSettings: Record<string, unknown> = {};
  const transport = objectValue(proxy.transport);
  const transportType = textValue(transport?.type) || 'tcp';
  if (transportType === 'ws') {
    const headers = objectValue(transport?.headers);
    streamSettings.method = 'websocket';
    streamSettings.wsSettings = {
      ...(textValue(transport?.path) ? { path: transport?.path } : {}),
      ...(textValue(headers?.Host) ? { headers: { Host: headers?.Host } } : {}),
    };
  } else if (transportType === 'grpc') {
    streamSettings.method = 'grpc';
    streamSettings.grpcSettings = { serviceName: textValue(transport?.service_name) || '' };
  } else if (transportType === 'xhttp' || transportType === 'http') {
    streamSettings.method = 'xhttp';
    const host = transportType === 'http'
      ? (Array.isArray(transport?.host) ? transport.host[0] : transport?.host)
      : transport?.host;
    streamSettings.xhttpSettings = {
      ...(textValue(transport?.path) ? { path: transport?.path } : {}),
      ...(textValue(host) ? { host } : {}),
      ...(transportType === 'http' ? { mode: 'stream-one' } : {}),
      ...(textValue(transport?.mode) ? { mode: transport?.mode } : {}),
      ...(objectValue(transport?.extra) ? { extra: transport?.extra } : {}),
    };
  } else if (transportType !== 'tcp') {
    throw new Error(`Unsupported transport: ${transportType}`);
  }

  const tls = objectValue(proxy.tls);
  const reality = objectValue(tls?.reality);
  const utls = objectValue(tls?.utls);
  const fingerprint = textValue(utls?.fingerprint);
  if (reality) {
    streamSettings.security = 'reality';
    streamSettings.realitySettings = {
      ...(textValue(tls?.server_name) ? { serverName: tls?.server_name } : {}),
      ...(fingerprint ? { fingerprint } : {}),
      ...(textValue(reality.public_key) ? { publicKey: reality.public_key } : {}),
      ...(textValue(reality.short_id) ? { shortId: reality.short_id } : {}),
    };
  } else if (tls?.enabled === true) {
    streamSettings.security = 'tls';
    streamSettings.tlsSettings = {
      ...(textValue(tls.server_name) ? { serverName: tls.server_name } : {}),
      ...(fingerprint ? { fingerprint } : {}),
    };
  }

  return {
    tag: 'proxy',
    protocol: type,
    settings,
    ...(Object.keys(streamSettings).length ? { streamSettings } : {}),
  };
}

function processPatterns(apps: AppRule[], running: RunningApp[]): string[] {
  const patterns = apps.flatMap(rule => {
    if (rule.kind === 'term') {
      return running.filter(app => matchesRule(rule, app)).flatMap(app => [
        app.name,
        xrayPath(app.path),
      ]);
    }
    if (rule.kind === 'path') return [xrayPath(rule.pattern)];

    const path = normalizePath(rule.pattern);
    const root = safeAppRoot(`${path}${isWindowsPath(path) ? '\\' : '/'}placeholder`, path);
    if (!root || normalizePath(root) !== path) throw new Error(`Invalid or shared application directory: ${rule.pattern}`);
    return [`${xrayPath(path).replace(/\/+$/, '')}/`];
  });
  return [...new Set(patterns.filter(Boolean))];
}

export function generateConfig({ proxy, apps, mode = 'inclusive', logLevel = 'info', running = [] }: ConfigOptions): Record<string, unknown> {
  if (mode !== 'whole' && !apps.length) throw new Error('Select at least one valid application');
  const processes = mode === 'whole' ? [] : processPatterns(apps, running);
  if (mode !== 'whole' && !processes.length) {
    throw new Error('No selected processes are running. Start a selected application before connecting.');
  }

  const selectedOutbound = mode === 'inclusive' ? 'proxy' : 'direct';
  const defaultOutbound = mode === 'inclusive' ? 'direct' : 'proxy';
  const serverRule = proxy.server.includes(':')
    ? { ip: [`${proxy.server}/128`] }
    : /^\d{1,3}(?:\.\d{1,3}){3}$/.test(proxy.server)
      ? { ip: [`${proxy.server}/32`] }
      : { domain: [`full:${proxy.server}`] };
  const rules: Record<string, unknown>[] = [
    { type: 'field', network: 'tcp,udp', port: '53', outboundTag: 'dns-out' },
  ];

  if (mode === 'whole') {
    rules.push(
      { type: 'field', ...serverRule, outboundTag: 'direct' },
      { type: 'field', ip: privateNetworks, outboundTag: 'direct' },
    );
  } else {
    rules.push({ type: 'field', process: processes, outboundTag: selectedOutbound });
  }

  const level = logLevel === 'trace' ? 'debug' : logLevel === 'warn' || logLevel === 'fatal' || logLevel === 'panic' ? 'warning' : logLevel;
  return {
    log: { loglevel: level },
    dns: { servers: ['https://1.1.1.1/dns-query'], queryStrategy: 'UseSystem' },
    inbounds: [{
      tag: 'tun-in',
      protocol: 'tun',
      settings: {
        name: 'SplitTunnel',
        gateway: ['172.19.0.1/30', 'fdfe:dcba:9876::1/126'],
        autoSystemRoutingTable: ['0.0.0.0/0', '::/0'],
        autoOutboundsInterface: 'auto',
        dns: ['1.1.1.1'],
      },
    }],
    outbounds: defaultOutbound === 'proxy'
      ? [xrayOutbound(proxy), { tag: 'direct', protocol: 'freedom' }, { tag: 'dns-out', protocol: 'dns' }]
      : [{ tag: 'direct', protocol: 'freedom' }, xrayOutbound(proxy), { tag: 'dns-out', protocol: 'dns' }],
    routing: { domainStrategy: 'IPIfNonMatch', rules },
  };
}
