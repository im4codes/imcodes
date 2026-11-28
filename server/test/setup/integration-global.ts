/**
 * Vitest globalSetup for integration tests.
 *
 * Starts a PostgreSQL container once before all integration test files,
 * exposes the connection URL via environment variable, and stops the
 * container after all tests complete.
 *
 * Pool lifecycle (open / close) is handled per test file in beforeAll/afterAll.
 */

import { PostgreSqlContainer } from '@testcontainers/postgresql';

class CappedPostgreSqlContainer extends PostgreSqlContainer {
  protected override async beforeContainerCreated(): Promise<void> {
    await super.beforeContainerCreated?.();
    this.hostConfig.PidsLimit = 256;
    this.hostConfig.AutoRemove = true;
  }
}

export async function setup() {
  const container = await new CappedPostgreSqlContainer('pgvector/pgvector:pg18')
    .withAutoRemove(true)
    .withResourcesQuota({ cpu: 2, memory: 2 })
    .start();
  process.env.TEST_DATABASE_URL = container.getConnectionUri();
  process.env.TEST_PG_CONTAINER_ID = container.getId();

  return async function teardown() {
    await container.stop({ remove: true }).catch(() => {});
  };
}
