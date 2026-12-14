import { b64urlDecode, b64urlEncode, randomBytes } from './crypto';

export type PrfProvider = {
  isSupported(): Promise<boolean>;
  register(): Promise<{ credentialId: string; prfSalt: string }>;
  evaluate(credentialId: string, prfSalt: string): Promise<ArrayBuffer>;
};

/** The device or browser cannot do passkey unlock; the UI offers a passphrase instead. */
export class PrfUnsupportedError extends Error {
  readonly code = 'prf_unsupported';
  constructor() {
    super('prf_unsupported');
    this.name = 'PrfUnsupportedError';
  }
}

type PrfResults = { enabled?: boolean; results?: { first?: ArrayBuffer } };
const prfOf = (cred: PublicKeyCredential): PrfResults | undefined =>
  (cred.getClientExtensionResults() as { prf?: PrfResults }).prf;

export function createWebAuthnPrfProvider(): PrfProvider {
  const rpId = () => globalThis.location.hostname;
  const credentials = () => globalThis.navigator?.credentials;
  return {
    async isSupported() {
      if (!credentials() || typeof globalThis.PublicKeyCredential === 'undefined') return false;
      const pkc = globalThis.PublicKeyCredential as unknown as {
        getClientCapabilities?: () => Promise<Record<string, boolean>>;
      };
      if (typeof pkc.getClientCapabilities === 'function') {
        try {
          if ((await pkc.getClientCapabilities())['extension:prf'] === false) return false;
        } catch {
          // capability lookup failed: fall through, registration will tell
        }
      }
      return true;
    },

    async register() {
      const prfSalt = b64urlEncode(randomBytes(32));
      const cred = (await credentials()!.create({
        publicKey: {
          rp: { name: 'Review-MD', id: rpId() },
          user: { id: randomBytes(16) as BufferSource, name: 'reviewmd-vault', displayName: 'Review-MD' },
          challenge: randomBytes(32) as BufferSource,
          pubKeyCredParams: [
            { type: 'public-key', alg: -7 },
            { type: 'public-key', alg: -257 },
          ],
          authenticatorSelection: { userVerification: 'required', residentKey: 'preferred' },
          extensions: { prf: {} } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      if (!cred || prfOf(cred)?.enabled !== true) throw new PrfUnsupportedError();
      return { credentialId: b64urlEncode(cred.rawId), prfSalt };
    },

    async evaluate(credentialId, prfSalt) {
      const cred = (await credentials()!.get({
        publicKey: {
          challenge: randomBytes(32) as BufferSource,
          rpId: rpId(),
          userVerification: 'required',
          allowCredentials: [{ type: 'public-key', id: b64urlDecode(credentialId) as BufferSource }],
          extensions: {
            prf: { eval: { first: b64urlDecode(prfSalt) as BufferSource } },
          } as AuthenticationExtensionsClientInputs,
        },
      })) as PublicKeyCredential | null;
      const first = cred ? prfOf(cred)?.results?.first : undefined;
      if (!first) throw new PrfUnsupportedError();
      return first;
    },
  };
}
