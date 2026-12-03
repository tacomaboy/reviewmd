// Values shared by the mock GitHub, the end-to-end config and scripts/write-e2e-vars.mjs. Imports nothing, so plain Node can load it.
// All of them are fake: the mock accepts them and GitHub never has.
export const MOCK_GITHUB_PORT = 5199;
export const MOCK_GITHUB_ORIGIN = `http://localhost:${MOCK_GITHUB_PORT}`;

export const MOCK_APP = {
  clientId: 'Iv1.e2emock0000000000',
  clientSecret: 'e2e-mock-client-secret-not-real',
  slug: 'reviewmd-e2e',
};

/** The person the mock signs in, and whose key every token it issues belongs to. */
export const MOCK_VIEWER = { login: 'octo-e2e', id: 4242, avatarUrl: 'https://example.invalid/octo.png' };
