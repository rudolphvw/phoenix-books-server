declare namespace Cloudflare {
  interface Env {
    AUTH_PEPPER: string;
    PUSH_TOKEN_KEY: string;
    PUSH_TOKEN_KEY_ID: string;
    TEST_MIGRATIONS: { name: string; queries: string[] }[];
  }
}
