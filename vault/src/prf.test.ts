import { afterEach, describe, expect, test, vi } from 'vitest';
import { createWebAuthnPrfProvider, PrfUnsupportedError } from './prf';
import { b64urlDecode, b64urlEncode } from './crypto';

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- loose stub shape
type Opts = { publicKey: any };
function stub(opts: { enabled?: boolean; first?: ArrayBuffer | null }) {
  const create = vi.fn(async (_o: Opts) => ({
    rawId: new Uint8Array([9, 8, 7]).buffer,
    getClientExtensionResults: () => ({ prf: opts.enabled === undefined ? undefined : { enabled: opts.enabled } }),
  }));
  const get = vi.fn(async (_o: Opts) => ({
    getClientExtensionResults: () => ({ prf: opts.first ? { results: { first: opts.first } } : {} }),
  }));
  vi.stubGlobal('navigator', { credentials: { create, get } });
  vi.stubGlobal('PublicKeyCredential', function () {});
  return { create, get };
}
afterEach(() => vi.unstubAllGlobals());

describe('prf provider', () => {
  test('register asks for prf, requires user verification, uses the page hostname', async () => {
    const { create } = stub({ enabled: true });
    const r = await createWebAuthnPrfProvider().register();
    const pk = create.mock.calls[0]![0].publicKey;
    expect(pk.rp.id).toBe(location.hostname);
    expect(pk.authenticatorSelection.userVerification).toBe('required');
    expect(pk.extensions).toEqual({ prf: {} });
    expect(r.credentialId).toBe(b64urlEncode(new Uint8Array([9, 8, 7])));
    expect(b64urlDecode(r.prfSalt).byteLength).toBe(32);
  });

  test('register fails with a typed error when prf is not enabled', async () => {
    stub({ enabled: false });
    await expect(createWebAuthnPrfProvider().register()).rejects.toBeInstanceOf(PrfUnsupportedError);
    stub({});
    await expect(createWebAuthnPrfProvider().register()).rejects.toMatchObject({ code: 'prf_unsupported' });
  });

  test('evaluate sends the salt as eval.first for the stored credential', async () => {
    const out = new Uint8Array(32).fill(5).buffer;
    const { get } = stub({ first: out });
    const salt = b64urlEncode(new Uint8Array(32).fill(1));
    const got = await createWebAuthnPrfProvider().evaluate(b64urlEncode(new Uint8Array([9, 8, 7])), salt);
    expect(new Uint8Array(got)).toEqual(new Uint8Array(out));
    const pk = get.mock.calls[0]![0].publicKey;
    expect(pk.rpId).toBe(location.hostname);
    expect(pk.userVerification).toBe('required');
    expect(pk.allowCredentials).toHaveLength(1);
    expect(new Uint8Array(pk.allowCredentials[0].id)).toEqual(new Uint8Array([9, 8, 7]));
    expect(new Uint8Array(pk.extensions.prf.eval.first)).toEqual(new Uint8Array(32).fill(1));
  });

  test('evaluate throws typed error when no prf result comes back', async () => {
    stub({ first: null });
    await expect(createWebAuthnPrfProvider().evaluate('CQgH', 'AA')).rejects.toBeInstanceOf(PrfUnsupportedError);
  });

  test('isSupported', async () => {
    vi.stubGlobal('navigator', {});
    expect(await createWebAuthnPrfProvider().isSupported()).toBe(false);
    stub({});
    expect(await createWebAuthnPrfProvider().isSupported()).toBe(true);
    const caps = vi.fn(async () => ({ 'extension:prf': false }));
    vi.stubGlobal('PublicKeyCredential', Object.assign(function () {}, { getClientCapabilities: caps }));
    expect(await createWebAuthnPrfProvider().isSupported()).toBe(false);
    vi.stubGlobal('PublicKeyCredential', Object.assign(function () {}, { getClientCapabilities: async () => ({ 'extension:prf': true }) }));
    expect(await createWebAuthnPrfProvider().isSupported()).toBe(true);
  });
});
