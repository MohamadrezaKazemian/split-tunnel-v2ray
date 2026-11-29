import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { generateConfig } from '../src/core/config';
import { parseLink } from '../src/core/links';
const dir = mkdtempSync(join(tmpdir(), 'split-tunnel-check-'));
const xray = process.env.XRAY || 'xray';
function validate(config: Record<string, unknown>, label: string, file: string) {
  writeFileSync(file, JSON.stringify(config, null, 2));
  const result = spawnSync(xray, ['run', '-test', '-config', file], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exitCode = result.status || 1;
  else console.log(`${label} config passed Xray validation`);
}
try {
  const file = join(dir, 'config.json');
  const proxy = parseLink('vless://00000000-0000-4000-8000-000000000000@example.com:443?security=tls').outbound;
  for (const mode of ['inclusive', 'exclusive', 'whole'] as const) {
    const apps = mode === 'whole' ? [] : [{ kind:'term' as const, label:'sample', pattern:'sample-app' }, { kind:'app' as const, label:'Browser', pattern:'/opt/Browser+X' }, { kind:'app' as const, label:'Chrome', pattern:'C:\\Program Files\\Chrome' }];
    const running = mode === 'whole' ? [] : [{ name:'sample-app', path:'/usr/bin/sample-app' }];
    const config = generateConfig({ proxy, apps, mode, running });
    const inbounds = config.inbounds;
    const routing = config.routing;
    if (!Array.isArray(inbounds) || !routing || typeof routing !== 'object') throw new Error('Generated Xray config is incomplete');
    const tun = inbounds.find(inbound => inbound && typeof inbound === 'object' && 'protocol' in inbound && inbound.protocol === 'tun');
    if (!tun || typeof tun !== 'object' || !('settings' in tun) || !tun.settings || typeof tun.settings !== 'object') throw new Error('Generated Xray TUN inbound is incomplete');
    if (process.platform === 'win32') tun.settings.autoSystemWfpBlockLeak = ['dns', 'misconfigtun'];
    if (process.platform === 'linux') tun.settings.autoSystemDnsToGateway = true;
    inbounds.push({ tag:'ping-in', listen:'127.0.0.1', port:19080, protocol:'http', settings:{} });
    const rules = (routing as Record<string, unknown>).rules;
    if (!Array.isArray(rules)) throw new Error('Generated Xray routing rules are missing');
    rules.unshift({ type:'field', inboundTag:['ping-in'], outboundTag:'proxy' });
    validate(config, mode, file);
  }

  const encryption = 'mlkem768x25519plus.native.0rtt.100-111-1111.75-0-111.50-0-3333.ptjHQxBQxTJ9MWr2cd5qWIflBSACHOevTauCQwa_71U';
  const xhttpProxy = parseLink(`vless://00000000-0000-4000-8000-000000000000@example.com:443?encryption=${encryption}&security=reality&sni=example.com&fp=chrome&pbk=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&sid=01234567&type=xhttp&mode=stream-one&path=%2F&host=example.com&extra=${encodeURIComponent(JSON.stringify({noGRPCHeader:true}))}`).outbound;
  const xhttpConfig = generateConfig({ proxy:xhttpProxy, apps:[], mode:'whole' });
  validate(xhttpConfig, 'VLESS Encryption, XHTTP, and Reality', file);
} finally { rmSync(dir, { recursive: true, force: true }); }
