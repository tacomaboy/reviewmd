import 'fake-indexeddb/auto';
import { setPassphraseIterationsForTests } from './src/crypto.testing';

// PBKDF2 at 600,000 iterations is slow; the suite runs it at 1,000 through the test-only seam.
setPassphraseIterationsForTests(1000);
