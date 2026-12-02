import { describe, expect, it } from '@jest/globals';
import {
  hostProblem,
  ipLiteralOf,
  isPublicAddress,
} from '../../../src/common/utils/address-policy.util.js';

describe('isPublicAddress', () => {
  it('allows public unicast addresses', () => {
    for (const address of [
      '8.8.8.8',
      '1.1.1.1',
      '140.82.112.3',
      '2606:4700:4700::1111',
      '2a00:1450:4001:80b::200e',
    ]) {
      expect(isPublicAddress(address)).toBe(true);
    }
  });

  it('refuses private, loopback, link-local, CGNAT, multicast and reserved IPv4', () => {
    for (const address of [
      '0.0.0.0',
      '10.1.2.3',
      '100.64.0.1',
      '100.127.255.254',
      '127.0.0.1',
      '127.255.255.255',
      '169.254.169.254', // cloud metadata
      '172.16.0.1',
      '172.31.255.255',
      '192.0.0.8',
      '192.0.2.1',
      '192.168.1.1',
      '198.18.0.1',
      '198.51.100.7',
      '203.0.113.9',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    }
  });

  it('refuses loopback, unique-local, link-local, multicast and documentation IPv6', () => {
    for (const address of [
      '::',
      '::1',
      'fc00::1',
      'fd12:3456::1',
      'fe80::1',
      'ff02::1',
      '2001:db8::1',
      '64:ff9b:1::1',
    ]) {
      expect([address, isPublicAddress(address)]).toEqual([address, false]);
    }
  });

  it('looks inside IPv6 forms that carry an IPv4 address', () => {
    // IPv4-mapped, in dotted and in hex form.
    expect(isPublicAddress('::ffff:127.0.0.1')).toBe(false);
    expect(isPublicAddress('::ffff:7f00:1')).toBe(false);
    expect(isPublicAddress('::ffff:a9fe:a9fe')).toBe(false);
    expect(isPublicAddress('::ffff:8.8.8.8')).toBe(true);
    // NAT64 and 6to4.
    expect(isPublicAddress('64:ff9b::10.0.0.1')).toBe(false);
    expect(isPublicAddress('64:ff9b::808:808')).toBe(true);
    expect(isPublicAddress('2002:c0a8:0101::1')).toBe(false);
    expect(isPublicAddress('2002:0808:0808::1')).toBe(true);
  });

  it('refuses what is not an IP address, and scoped IPv6', () => {
    for (const address of [
      '',
      'localhost',
      'example.com',
      '1.2.3',
      'fe80::1%eth0',
      '2606:4700::1%1',
    ]) {
      expect(isPublicAddress(address)).toBe(false);
    }
  });
});

describe('ipLiteralOf', () => {
  it('finds IP hosts, as URL normalizes them', () => {
    expect(ipLiteralOf(new URL('http://127.1/').hostname)).toBe('127.0.0.1');
    expect(ipLiteralOf(new URL('http://2130706433/').hostname)).toBe('127.0.0.1');
    expect(ipLiteralOf(new URL('http://0x7f.0.0.1/').hostname)).toBe('127.0.0.1');
    expect(ipLiteralOf(new URL('http://[::ffff:127.0.0.1]/').hostname)).toBe('::ffff:7f00:1');
    expect(ipLiteralOf('prometheus.example.com')).toBeUndefined();
  });
});

describe('hostProblem', () => {
  it('accepts public names and addresses', () => {
    expect(hostProblem('prometheus.example.com', isPublicAddress)).toBeUndefined();
    expect(hostProblem('8.8.8.8', isPublicAddress)).toBeUndefined();
  });

  it('refuses private addresses, localhost, internal domains and names without a dot', () => {
    for (const host of [
      '127.0.0.1',
      '[::1]',
      'localhost',
      'grafana.localhost',
      'prometheus.internal',
      'printer.local',
      'router.home.arpa',
      'postgres',
      'metadata.google.internal',
    ]) {
      expect([host, hostProblem(host, isPublicAddress)]).toEqual([host, expect.any(String)]);
    }
  });

  it('lets the policy decide for IP addresses (tests allow loopback)', () => {
    expect(hostProblem('127.0.0.1', () => true)).toBeUndefined();
  });
});
