import { describe, expect, it } from 'vitest';
import { serverUrl as cliUrl } from '../src/url.js';
import { serverUrl as testingUrl } from '../../testing/src/url.js';

describe.each([['cli', cliUrl], ['testing', testingUrl]])('where the %s sends the key', (_name, serverUrl) => {
  it('accepts https addresses and drops a trailing slash', () => {
    expect(serverUrl('https://app.flagdock.com')).toBe('https://app.flagdock.com');
    expect(serverUrl('https://flags.example.com/base/')).toBe('https://flags.example.com/base');
    expect(serverUrl(' https://flags.example.com:8443// ')).toBe('https://flags.example.com:8443');
  });

  it('accepts plain http only for this machine', () => {
    expect(serverUrl('http://localhost:4300')).toBe('http://localhost:4300');
    expect(serverUrl('http://127.0.0.1:4300/')).toBe('http://127.0.0.1:4300');
    expect(serverUrl('http://[::1]:4300')).toBe('http://[::1]:4300');
    expect(serverUrl('http://flags.example.com')).toBeUndefined();
    expect(serverUrl('http://localhost.example.com')).toBeUndefined();
    expect(serverUrl('http://127.0.0.1.nip.io')).toBeUndefined();
  });

  it('refuses anything else', () => {
    for (const bad of ['', 'app.flagdock.com', 'ftp://example.com', 'file:///etc/passwd', 'javascript:alert(1)',
      'https://user:pass@example.com', 'https://example.com/?x=1', 'https://example.com/#x']) {
      expect(serverUrl(bad), bad).toBeUndefined();
    }
  });
});
