import { ORG, REQUIRED_VARS, TOKENS } from './env';

export default function setup(): void {
  if (!ORG && Object.values(TOKENS).every((t) => !t)) {
    console.log(
      `Contract tests need a test org and tokens. Set RMD_TEST_ORG and any of ${REQUIRED_VARS.slice(1).join(', ')} (see contract/README.md). Every test will be skipped.`,
    );
  }
}
