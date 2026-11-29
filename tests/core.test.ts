import { describe, expect, it } from 'vitest';
import { parseLink, parseSubscription } from '../src/core/links';
import { generateConfig } from '../src/core/config';

const b64 = (s: string) => Buffer.from(s).toString('base64url');

describe('link parser', () => {
  it('parses VLESS with Reality and websocket', () => {
    const p = parseLink('vless://abc@example.com:443?security=reality&sni=example.com&fp=chrome&pbk=key&sid=12&type=ws&path=%2Fws#Test');
    expect(p.name).toBe('Test');
    expect(p.outbound).toMatchObject({ type: 'vless', uuid: 'abc', server: 'example.com', server_port: 443, tls: { reality: { public_key: 'key' } }, transport: { type: 'ws', path: '/ws' } });
  });
  it('parses a proxy link with a human-readable label', () => {
    expect(parseLink('first one : vless://abc@example.com:443').outbound).toMatchObject({ type: 'vless', uuid: 'abc', server: 'example.com' });
  });
  it('preserves VLESS Encryption for Xray', () => {
    expect(parseLink('vless://abc@example.com:443?encryption=mlkem768x25519plus.native.0rtt.key').outbound).toMatchObject({
      type: 'vless', encryption: 'mlkem768x25519plus.native.0rtt.key',
    });
  });
  it('parses XHTTP mode and extra settings', () => {
    const link = 'vless://abc@example.com:443?type=xhttp&mode=stream-one&path=%2F&host=tun.example&extra=%7B%22noGRPCHeader%22%3Atrue%7D';
    expect(parseLink(link).outbound.transport).toEqual({
      type: 'xhttp', path: '/', host: 'tun.example', mode: 'stream-one', extra: { noGRPCHeader: true },
    });
  });
  it('maps supported VLESS packet encoding', () => {
    expect(parseLink('vless://abc@example.com:443?packetEncoding=xudp').outbound).toMatchObject({ packet_encoding: 'xudp' });
  });
  it('parses VMess', () => {
    expect(parseLink('vmess://' + b64(JSON.stringify({ add: 'example.org', port: '443', id: 'id', ps: 'VM', net: 'ws', path: '/x', tls: 'tls' }))).outbound).toMatchObject({ type: 'vmess', uuid: 'id', transport: { type: 'ws' }, tls: { enabled: true } });
  });
  it('parses Trojan', () => {
    expect(parseLink('trojan://secret@example.com:443#Trojan').outbound).toMatchObject({ type: 'trojan', password: 'secret', tls: { enabled: true } });
  });
  it('parses both Shadowsocks forms', () => {
    for (const link of [`ss://${b64('aes-256-gcm:secret')}@example.com:8388`, `ss://${b64('aes-256-gcm:secret@example.com:8388')}`]) {
      expect(parseLink(link).outbound).toMatchObject({ type: 'shadowsocks', method: 'aes-256-gcm', password: 'secret' });
    }
  });
  it('parses plain and base64 subscriptions', () => {
    const lines = 'trojan://a@example.com:443\nvless://b@example.org:443';
    expect(parseSubscription(lines).profiles).toHaveLength(2);
    expect(parseSubscription(b64(lines)).profiles).toHaveLength(2);
  });
  it('imports subscriptions with XHTTP and VLESS Encryption', () => {
    const parsed = parseSubscription('vless://a@example.com:443\nvless://a@example.org:443?type=xhttp&encryption=mlkem768x25519plus.native.0rtt.key');
    expect(parsed.profiles).toHaveLength(2);
    expect(parsed.skipped).toEqual([]);
  });
  it('reports malformed XHTTP settings in subscriptions', () => {
    expect(parseSubscription('vless://a@example.com:443\nvless://b@example.org:443?type=xhttp&extra=invalid').skipped).toEqual([
      { line: 2, reason: 'Invalid XHTTP extra data' },
    ]);
  });
  it('rejects invalid and unsupported inputs', () => {
    expect(() => parseLink('vless://x@example.com:99999')).toThrow();
    expect(() => parseLink('ss://x@example.com:123?plugin=foo')).toThrow();
    expect(() => parseLink('vless://x@example.com:443?type=quic')).toThrow();
    expect(() => parseSubscription('garbage')).toThrow();
  });
});

describe('config generator', () => {
  const proxy = parseLink('trojan://secret@example.com:443').outbound;
  it.each(['inclusive', 'exclusive'] as const)('generates %s process rules', mode => {
    const c = generateConfig({ proxy, mode, apps: [{ kind: 'term', label: 'Telegram', pattern: 'telegram' }], running: [{ name: 'Telegram Helper', path: '/opt/Telegram/helper' }] }) as any;
    expect(c.outbounds[0].tag).toBe(mode === 'inclusive' ? 'direct' : 'proxy');
    expect(c.routing.rules[1]).toMatchObject({ process: ['Telegram Helper', '/opt/Telegram/helper'], outboundTag: mode === 'inclusive' ? 'proxy' : 'direct' });
    expect(c.routing.rules[0]).toMatchObject({ network: 'tcp,udp', port: '53', outboundTag: 'dns-out' });
  });
  it('rejects empty selections and shared app roots', () => {
    expect(() => generateConfig({ proxy, apps: [] })).toThrow();
    expect(() => generateConfig({ proxy, apps: [{ kind: 'app', label: 'bad', pattern: '/usr/bin' }] })).toThrow();
  });
  it('requires a running process for snapshot term rules', () => {
    expect(() => generateConfig({ proxy, apps: [{ kind: 'term', label: 'Telegram', pattern: 'telegram' }] })).toThrow('No selected processes are running');
  });
  it('generates a dual-stack whole-system tunnel without application rules', () => {
    const c = generateConfig({ proxy, mode: 'whole', apps: [] }) as any;
    expect(c.outbounds[0].tag).toBe('proxy');
    expect(c.inbounds[0].settings.gateway).toContain('fdfe:dcba:9876::1/126');
    expect(c.routing.rules).toContainEqual({ type: 'field', domain: ['full:example.com'], outboundTag: 'direct' });
    expect(c.routing.rules).toContainEqual(expect.objectContaining({ ip: expect.arrayContaining(['127.0.0.0/8', '::1/128', 'fc00::/7']), outboundTag: 'direct' }));
    expect(c.dns.servers).toContain('https://1.1.1.1/dns-query');
  });
  it('bypasses an IP proxy endpoint in whole-system mode', () => {
    const ipProxy = parseLink('trojan://secret@[2001:db8::1]:443').outbound;
    const c = generateConfig({ proxy: ipProxy, mode: 'whole', apps: [] }) as any;
    expect(c.routing.rules).toContainEqual({ type: 'field', ip: ['2001:db8::1/128'], outboundTag: 'direct' });
  });
  it('generates Xray VLESS Encryption and XHTTP transport fields', () => {
    const vless = parseLink('vless://abc@example.com:443?encryption=mlkem768x25519plus.native.0rtt.key&security=reality&sni=example.com&fp=chrome&pbk=key&sid=12&type=xhttp&mode=stream-one&path=%2F');
    const c = generateConfig({ proxy: vless.outbound, mode: 'whole', apps: [] }) as any;
    expect(c.outbounds[0]).toMatchObject({
      tag: 'proxy',
      protocol: 'vless',
      settings: { vnext: [{ users: [{ id: 'abc', encryption: 'mlkem768x25519plus.native.0rtt.key' }] }] },
      streamSettings: { method: 'xhttp', security: 'reality', xhttpSettings: { path: '/', mode: 'stream-one' }, realitySettings: { publicKey: 'key', shortId: '12', fingerprint: 'chrome' } },
    });
  });
});
