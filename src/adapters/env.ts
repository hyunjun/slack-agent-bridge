/**
 * Environment for agent child processes.
 *
 * The parent environment is never copied. It can hold Slack and Discord tokens, live credentials
 * and session variables, and anything an agent process receives is one shell command away from the
 * model. Every variable a child gets is named here or passed explicitly by the caller.
 *
 * No caller can pass a variable whose name starts with SLACK_ or DISCORD_, nor GH_TOKEN,
 * GITHUB_TOKEN, NPM_TOKEN or SSH_AUTH_SOCK: the builder throws an error that names the variable.
 */

export type BaseEnv = {
  /** PATH for the agent and the commands it runs, captured when the service was installed. */
  path: string;
  home: string;
  tmpdir: string;
  lang?: string;
  user?: string;
};

/** Variables that must not reach an agent process under any name the caller might pass. */
const NEVER_PASS: readonly RegExp[] = [
  /^SLACK_/,
  /^DISCORD_/,
  /^GH_TOKEN$/,
  /^GITHUB_TOKEN$/,
  /^NPM_TOKEN$/,
  /^SSH_AUTH_SOCK$/,
];

/** Credentials for model providers other than Amazon Bedrock. */
const NON_BEDROCK_CREDENTIALS: readonly string[] = [
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'OPENAI_API_KEY',
  'CODEX_API_KEY',
];

/**
 * Build a child environment from an allowlist.
 * @param extra Variables the caller adds on purpose, such as Bedrock settings or a config directory.
 */
export function buildChildEnv(
  base: BaseEnv,
  extra: Readonly<Record<string, string>> = {},
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: base.path,
    HOME: base.home,
    TMPDIR: base.tmpdir,
    LANG: base.lang ?? 'en_US.UTF-8',
  };
  if (base.user !== undefined) {
    env.USER = base.user;
    env.LOGNAME = base.user;
  }
  for (const [key, value] of Object.entries(extra)) {
    if (NEVER_PASS.some((pattern) => pattern.test(key))) {
      throw new Error(`refusing to pass ${key} to an agent process`);
    }
    env[key] = value;
  }
  return env;
}

/**
 * Production sessions run on Amazon Bedrock only. Throws when the environment would let an agent
 * authenticate to another provider instead.
 */
export function assertBedrockOnly(env: Readonly<Record<string, string>>): void {
  const found = NON_BEDROCK_CREDENTIALS.filter((key) => key in env);
  if (found.length > 0) {
    throw new Error(`agent environment carries non-Bedrock credentials: ${found.join(', ')}`);
  }
}
