import os from 'node:os';

// Parse dotted IPv4 address into unsigned 32-bit integer; returns null if invalid.
function ipv4ToInt(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const octet = Number(part);
    if (octet < 0 || octet > 255) return null;
    num = (num * 256) + octet;
  }
  return num >>> 0;
}

// Strip IPv4-mapped IPv6 prefix and interface zone index.
export function normalizeIp(rawIp) {
  if (!rawIp || typeof rawIp !== 'string') return '';
  let ip = rawIp.trim();
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx !== -1) ip = ip.slice(0, zoneIdx);
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  return ip;
}

function isPrivateRfc1918(ip) {
  const n = ipv4ToInt(ip);
  if (n === null) return false;
  const a = (n >>> 24) & 0xff;
  const b = (n >>> 16) & 0xff;
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

// Return active non-internal IPv4 interface subnets and IPv6 /64 prefixes.
export function getLocalInterfaces() {
  const nets = os.networkInterfaces();
  const ipv4 = [];
  const ipv6 = [];

  for (const [name, entries] of Object.entries(nets)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.internal) continue;
      if (entry.family === 'IPv4') {
        const ipInt = ipv4ToInt(entry.address);
        const maskInt = ipv4ToInt(entry.netmask);
        if (ipInt !== null && maskInt !== null) {
          ipv4.push({ name, address: entry.address, ipInt, maskInt });
        }
      } else if (entry.family === 'IPv6') {
        ipv6.push({ name, address: entry.address.toLowerCase() });
      }
    }
  }
  return { ipv4, ipv6 };
}

// Pick the most suitable LAN IPv4 address for mobile Wi-Fi QR links.
export function getPreferredLanIp() {
  const { ipv4 } = getLocalInterfaces();
  const virtualPattern = /vethernet|virtual|vmware|vbox|wsl|docker|hyper-v|tailscale|zerotier/i;

  const nonVirtualPrivate = ipv4.find(
    (iface) => !virtualPattern.test(iface.name) && isPrivateRfc1918(iface.address)
  );
  if (nonVirtualPrivate) return nonVirtualPrivate.address;

  const anyPrivate = ipv4.find((iface) => isPrivateRfc1918(iface.address));
  if (anyPrivate) return anyPrivate.address;

  const nonLinkLocal = ipv4.find((iface) => !iface.address.startsWith('169.254.'));
  return nonLinkLocal ? nonLinkLocal.address : '127.0.0.1';
}

// Verify remote socket IP is loopback or belongs to an active local subnet.
export function isSameNetwork(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;

  if (ip === '::1' || ip.startsWith('127.')) return true;

  const ipInt = ipv4ToInt(ip);
  const { ipv4, ipv6 } = getLocalInterfaces();

  if (ipInt !== null) {
    return ipv4.some((sub) => ((ipInt & sub.maskInt) >>> 0) === ((sub.ipInt & sub.maskInt) >>> 0));
  }

  // Allow link-local IPv6 or matching first 4 hextets (/64) on local LAN.
  const lower = ip.toLowerCase();
  if (lower.startsWith('fe80:')) return true;
  const remotePrefix = lower.split(':').slice(0, 4).join(':');
  return ipv6.some((iface) => iface.address.split(':').slice(0, 4).join(':') === remotePrefix);
}
