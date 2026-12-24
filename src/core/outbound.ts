// Requests to an address that an API caller chose.
//
// A caller must not reach the network Captain runs in through it, so a private
// address is refused. The check runs on the address the connection is about to
// use, for every redirect too, so a DNS name cannot change after it.
//
// Limits:
//   - a browser resolves names itself and follows its own redirects, so
//     assertPublicUrl() only covers the first address of a page
//   - CAPTAIN_ALLOW_PRIVATE_TARGETS turns the check off, for a target of your own

import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';
import { config } from './config.js';

const PRIVATE_IPV4: Array<[string, number]> = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // carrier NAT, Tailscale
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3] // multicast, reserved, broadcast
];
const PRIVATE_IPV6: Array<[string, number]> = [
  ['::', 128],
  ['::1', 128],
  ['2002::', 16], // 6to4, which embeds an IPv4 address
  ['fc00::', 7],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8]
];
// IPv4 inside IPv6: mapped addresses and NAT64.
const IPV4_PREFIXES = ['::ffff:', '64:ff9b::'];

const privateAddresses = new BlockList();
for (const [address, bits] of PRIVATE_IPV4) {
  privateAddresses.addSubnet(address, bits, 'ipv4');
  for (const prefix of IPV4_PREFIXES) privateAddresses.addSubnet(prefix + address, 96 + bits, 'ipv6');
}
for (const [address, bits] of PRIVATE_IPV6) privateAddresses.addSubnet(address, bits, 'ipv6');

export function isPrivateAddress(address: string): boolean {
  return privateAddresses.check(address, isIP(address) === 6 ? 'ipv6' : 'ipv4');
}

type Refuse = (address: string) => boolean;

const defaultRefuse: Refuse = (address) => !config.allowPrivateTargets && isPrivateAddress(address);

const REFUSED = 'the target is a private address';
const MAX_REDIRECTS = 5;

/** dns.lookup() that fails when any address of the name is refused. */
function guardedLookup(refuse: Refuse): LookupFunction {
  return (hostname, options, callback) => {
    dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, '');
      if (addresses.some(({ address }) => refuse(address))) return callback(new Error(REFUSED), '');
      if (options.all) return callback(null, addresses);
      callback(null, addresses[0].address, addresses[0].family);
    });
  };
}

/** The IP address a URL names directly, if it does. */
function literalAddress(url: URL): string | null {
  const host = url.hostname.replace(/^\[|\]$/g, '');
  return isIP(host) ? host : null;
}

/** Refuses what no lookup would see: another protocol, or a bare IP address. */
function checkUrl(url: URL, refuse: Refuse): void {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('the target is not an http or https url');
  const address = literalAddress(url);
  if (address && refuse(address)) throw new Error(REFUSED);
}

/** Throws unless a browser may open this page. */
export async function assertPublicUrl(target: string, refuse: Refuse = defaultRefuse): Promise<void> {
  const url = new URL(target);
  checkUrl(url, refuse);
  if (literalAddress(url)) return;
  const addresses = await dns.promises.lookup(url.hostname, { all: true });
  if (addresses.some(({ address }) => refuse(address))) throw new Error(REFUSED);
}

export interface PublicRequest {
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  /** Which addresses to refuse. Default: private ones, unless the config allows them. */
  refuse?: Refuse;
}

export interface PublicResponse {
  status: number;
  body: string;
}

function send(url: URL, request: PublicRequest, refuse: Refuse): Promise<PublicResponse & { location?: string }> {
  return new Promise((resolve, reject) => {
    const { method = 'GET', headers, body, signal } = request;
    const { request: open } = url.protocol === 'https:' ? https : http;
    // No agent: a pooled connection would skip the lookup.
    const req = open(url, { method, headers, signal, agent: false, lookup: guardedLookup(refuse) }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () =>
        resolve({
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
          location: res.headers.location
        })
      );
    });
    req.on('error', reject);
    req.end(body);
  });
}

/** Sends a request and follows redirects as fetch() does, but never to a refused address. */
export async function requestPublic(target: string | URL, request: PublicRequest = {}): Promise<PublicResponse> {
  const refuse = request.refuse ?? defaultRefuse;
  let url = new URL(target);
  let next = request;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    checkUrl(url, refuse);
    const { status, body, location } = await send(url, next, refuse);
    if (!location || ![301, 302, 303, 307, 308].includes(status)) return { status, body };
    url = new URL(location, url);
    // Only 307 and 308 repeat a POST with its body.
    if (status < 307) next = { signal: request.signal };
  }
  throw new Error('too many redirects');
}
